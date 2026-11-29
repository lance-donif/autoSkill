"""Replay creation, result projection and execution report routes."""
from __future__ import annotations

import asyncio
import contextlib
import json

from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse

from .. import data_refs, db, execution_inputs, projects, runner, task_reports, task_state
from ..replay import ir
from . import jobs, metrics
from .http import DashboardApp


def run_view(run: dict, *, results=None, connection=None) -> dict:
    run = metrics.run_values(run, results=results, connection=connection)
    run = runner.public_run(run, state=run["state"])
    run["case_ids"] = json.loads(run["case_ids"])
    query = "SELECT name FROM projects WHERE id = ?"
    args = (run["project_id"],)
    project = db.one(query, args) if connection is None else connection.execute(query, args).fetchone()
    run["project_name"] = project["name"] if project else run["project_id"]
    return run


def result_view(row: dict, *, connection=None) -> dict:
    detail = json.loads(row["detail"])
    state = task_state.result(row, detail, connection=connection)
    attempts = detail.get("attempts")
    if isinstance(attempts, list):
        group_ui = row.get("kind") == "ui" and sum(isinstance(item, dict) and item.get("kind") != "postcondition" for item in attempts) > 1
        for attempt in attempts:
            if not isinstance(attempt, dict):
                continue
            attempt.pop("ui", None)
            if not attempt.get("path"):
                continue
            record = task_state.attempt_record(attempt, result=row)
            attempt["outcome"] = task_state.case_outcome(record, record, evidence_valid=state["evidence"] == "valid") if record is not None else "fail"
            for field in ("request", "response", "duration_ms"):
                attempt.pop(field, None)
            # A derived postcondition does not execute the source's HTTP exchange or UI actions again.
            if record and attempt.get("kind") != "postcondition":
                if group_ui:
                    evidence = {key: record[key] for key in ("steps", "assertions", "screenshots", "setup_cases") if isinstance(record.get(key), list)}
                    if any(evidence.values()):
                        attempt["ui"] = evidence
                for field in ("request", "response"):
                    if isinstance(record.get(field), dict):
                        attempt[field] = record[field]
                if ("request" in attempt or "response" in attempt) and record.get("duration_ms") is not None:
                    attempt["duration_ms"] = record["duration_ms"]
            with contextlib.suppress(ValueError):
                attempt["path"] = str(data_refs.resolve(attempt["path"]))
    return {**row, "detail": detail, "state": state}


def _supplement_ui_steps(run: dict, results: list[dict]) -> None:
    """Project the run's frozen definition onto receipts which stopped before the final checks."""
    candidates = []
    for row in results:
        if row.get("kind") != "ui":
            continue
        detail = row["detail"]
        attempts = detail.get("attempts")
        observed = [detail]
        if isinstance(attempts, list):
            observed.extend(item["ui"] for item in attempts if isinstance(item, dict) and item.get("ui", {}).get("steps"))
        candidates.extend((row, item) for item in observed if _needs_step_definition(item))
    if not candidates or not run.get("input_manifest"):
        return
    try:
        cases = execution_inputs.load(run)["cases"]
    except ValueError:
        return
    for row, detail in candidates:
        case = cases.get(row["case_id"])
        if not case or row.get("case_content_hash") != execution_inputs.content_hash(case):
            continue
        definition = case.get("extensions", {}).get("automation", {})
        steps = detail.get("steps", [])
        actions = definition.get("actions", [])
        rules = definition.get("assertions", [])
        if steps:
            if row["state"].get("evidence") != "valid":
                continue
            # The target navigation is step zero; setup receipts precede it.
            attempted = len(steps) - len(detail.get("setup_cases", [])) - 1
            if attempted < 0:
                continue
            detail["pending_steps"] = _describe_steps(actions[attempted:] + rules)
        else:
            start = definition.get("start_url")
            detail["definition_steps"] = ([{"text": "打开 " + start}] if start else []) + _describe_steps(actions + rules)


def _needs_step_definition(detail: dict) -> bool:
    steps = detail.get("steps", [])
    return not steps or (steps[-1].get("status") in ("failed", "cancelled") and bool(steps[-1].get("error")))


def _describe_steps(items: list[dict]) -> list[dict]:
    return [{"text": item.get("name") or ir.describe(item), "check": "assertion" in item} for item in items]


def report_view(run: dict) -> dict:
    """Read existing delivery evidence without generating or retrying a report."""
    return task_reports.peek("run_" + run["id"])


def rerun_native(run: dict, body: dict) -> dict | JSONResponse:
    """Create a distinct full-asset run from the original frozen native identity."""
    from .. import native_run

    if body.get("failed_only") or "case_ids" in body or "case_id" in body:
        message = "原生资产暂不支持按失败项或单例精确重跑，请重跑完整原生资产"
        return JSONResponse({"detail": message, "error": message, "code": "native_partial_rerun_unsupported",
                             "details": {"supported": "full_asset"}}, status_code=400)
    if any(key in body for key in ("parameters", "head", "asset_id")) or body.get("engine", run["engine"]) != run["engine"]:
        message = "重新运行使用原资产版本和冻结参数；变更资产或参数请新建原生运行"
        return JSONResponse({"detail": message, "error": message, "code": "native_rerun_override_unsupported", "details": {}}, status_code=400)
    manifest = native_run._frozen(run)
    context = manifest.get("runtime_context", {})
    prepared = native_run.prepare(run["project_id"], manifest["asset_id"], head=manifest["head"], parameters=manifest["parameters"],
                                  session_id=run.get("session_id"), host=context.get("host", "generic"), host_session_id=context.get("host_session_id", ""))
    prepared["headed"] = run.get("headed", prepared["headed"])
    created = runner.enqueue(prepared)
    return {"id": created["id"], "total": created["total"], "family": "native", "dropped": 0, "queue_dispatcher": jobs.ensure_worker()}


def _register_run_creation_route(app: DashboardApp) -> None:
    """Register run creation route in their original order."""
    @app.post("/api/runs")
    async def start_runs(request: Request):
        """Queue runs: one project, or a batch across projects. Each item is {project_id, case_ids?, environment_id?, account_id?, inputs?}."""
        body = await request.json()
        engine = body.get("engine", "playwright")
        items = body.get("items") or [{
            "project_id": body.get("project_id"),
            "case_ids": body.get("case_ids"),
            "environment_id": body.get("environment_id"),
            "account_id": body.get("account_id"),
            "inputs": body.get("inputs"),
        }]
        batch = db.new_id("batch") if len(items) > 1 else None
        created, skipped = [], []
        first_error: ValueError | None = None
        for item in items:
            try:
                created.append(runner.create(
                    item["project_id"],
                    item.get("case_ids") or None,
                    engine,
                    batch_id=batch,
                    headed=body.get("headed"),
                    environment_id=item.get("environment_id") or None,
                    account_id=item.get("account_id") or None,
                    inputs=item.get("inputs"),
                    strict_variables=True,
                ))
            except execution_inputs.MissingVariablesError as error:
                if first_error is None:
                    first_error = error
                skipped.append({
                    "project_id": item.get("project_id"),
                    "reason": str(error),
                    "code": error.code,
                    "missing_variables": error.missing_variables,
                    "by_case": error.by_case,
                })
            except ValueError as error:
                if first_error is None:
                    first_error = error
                skipped.append({"project_id": item.get("project_id"), "reason": str(error)})
        if not created:
            if first_error is not None:
                raise first_error
            raise ValueError("没有可运行的用例")
        return {
            "batch_id": batch,
            "runs": [{
                "id": r["id"],
                "project_id": r["project_id"],
                "total": r["total"],
                "environment_id": r.get("environment_id", ""),
                "environment_name": r.get("environment_name", ""),
                "account_id": r.get("account_id", ""),
                "account_label": r.get("account_label", ""),
            } for r in created],
            "skipped": skipped,
        }


def _rerun_case_ids(run: dict, body: dict) -> list[str]:
    case_ids = json.loads(run["case_ids"])
    if "case_id" in body:
        case_id = body["case_id"]
        if run["family"] != "replay" or body.get("failed_only") or case_id not in case_ids:
            raise ValueError("请指定本次回放中的一条目标用例，单条重跑不能与只重跑未通过同时使用")
        return [case_id]
    if not body.get("failed_only"):
        return case_ids
    rows = db.rows("SELECT * FROM results WHERE run_id = ? AND prerequisite = 0", (run["id"],))
    case_ids = [row["case_id"] for row in rows if task_state.result(row)["outcome"] == "fail"]
    if not case_ids:
        raise ValueError("这次运行没有未通过的用例")
    return case_ids


def _register_run_detail_routes(app: DashboardApp) -> None:
    """Register run detail routes in their original order."""
    @app.get("/api/runs/{run_id}")
    def run_detail(run_id: str):
        with metrics.snapshot(metrics.Scope()) as snap:
            connection = snap["connection"]
            saved = connection.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
            if not saved:
                raise HTTPException(404, "运行不存在")
            run = dict(saved)
            rows = [dict(row) for row in connection.execute("SELECT * FROM results WHERE run_id = ? ORDER BY id", (run_id,))]
            missing = connection.execute(metrics.PLANNED_RESULTS + " AND plan.id=? ORDER BY target.key", (run_id,))
            results = [result_view(row, connection=connection) for row in rows]
            results.extend(result_view(dict(row), connection=connection) for row in missing)
            _supplement_ui_steps(run, results)
            view = run_view(run, results=rows, connection=connection)
        return {**view, "results": results, "test_report": report_view(run),
                **({"workflow_id": run["session_id"]} if run.get("trigger") == "workflow" and run.get("session_id") else {})}

    @app.post("/api/runs/{run_id}/cancel")
    def cancel_run(run_id: str):
        return run_view(jobs.cancel(run_id))

    @app.post("/api/runs/{run_id}/rerun")
    async def rerun(run_id: str, request: Request):
        """Run again as a new run; `failed_only` keeps just the cases with a failed verdict."""
        body = await request.json()
        if not isinstance(body, dict):
            raise ValueError("重新运行参数必须是对象")
        run = db.one("SELECT * FROM runs WHERE id = ?", (run_id,))
        if not run:
            raise HTTPException(404, "运行不存在")
        if run.get("family") == "native":
            return await asyncio.to_thread(rerun_native, run, body)
        if run.get("trigger") == "workflow":
            raise ValueError("这次运行属于原测试任务，请回到该任务或在 DSH 对话中继续诊断与验证；本次记录会保留")
        case_ids = _rerun_case_ids(run, body)
        from .. import candidate_publication, execution_inputs

        publication = candidate_publication.receipt(run_id)
        if publication:
            candidate = candidate_publication.read(publication["candidate_id"])
            batch = next(item for item in candidate["batches"] if item["id"] == publication["batch_id"])
            manifest = execution_inputs.load(run)
            queued = await asyncio.to_thread(candidate_publication.queue, publication["candidate_id"], case_ids=case_ids,
                                              engine=body.get("engine") or run["engine"], inputs=manifest.get("inputs"),
                                              api_only=manifest.get("api_only", False), repetitions=batch["repetitions"],
                                              headed=body.get("headed"), session_id=run.get("session_id"), plan_path=run.get("plan_path"))
            first = db.one("SELECT total FROM runs WHERE id = ?", (queued["run_id"],)) if queued["run_id"] else None
            return {**queued, "id": queued["run_id"], "total": first["total"] if first else 0, "dropped": 0}
        active = {c["id"] for c in projects.cases(run["project_id"])}
        kept = [c for c in case_ids if c in active]
        if not kept:
            raise ValueError("这些用例已被归档，无法重新运行")
        manifest = await asyncio.to_thread(execution_inputs.load, run) if run.get("input_manifest") else {}
        created = await asyncio.to_thread(runner.create, run["project_id"], kept, body.get("engine") or run["engine"],
                                          headed=body.get("headed"), session_id=run["session_id"], plan_path=run.get("plan_path"),
                                          inputs=manifest.get("inputs"), api_only=manifest.get("api_only", False),
                                          environment_id=run.get("environment_id") or None,
                                          account_id=run.get("account_id") or None)
        return {"id": created["id"], "total": created["total"], "dropped": len(case_ids) - len(kept)}

    @app.get("/api/runs/{run_id}/files/{name}")
    def run_file(run_id: str, name: str):
        """Screenshots of a run. Names are flat; anything else is refused."""
        folder = runner.evidence_dir(run_id).resolve()
        file = (folder / name).resolve()
        if file.parent != folder or file.suffix != ".png" or not file.is_file():
            raise HTTPException(404, "文件不存在")
        return FileResponse(file, media_type="image/png")


def register(app: DashboardApp) -> None:
    _register_run_creation_route(app)
    _register_run_detail_routes(app)
