#!/usr/bin/env node
// Unified multi-model HTTP agent loop for ASI v2 (supports Responses API & Chat Completions API).
// API keys are read ONLY from environment variables and NEVER persisted to disk.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function execShell(cmd, { cwd, env, timeoutMs = 60_000 }) {
  return new Promise((resolve) => {
    execFile(
      '/bin/bash',
      ['-lc', cmd],
      { cwd, env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const exitCode = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        const out = String(stdout || '');
        const errOut = String(stderr || '');
        const combined = `[exit=${exitCode}]\n${out}${errOut ? `\n[stderr]\n${errOut}` : ''}`.trim();
        // Keep tool output bounded so context stays focused.
        const clipped = combined.length > 10000
          ? `${combined.slice(0, 5000)}\n... [truncated ${combined.length - 8500} chars] ...\n${combined.slice(-3500)}`
          : combined;
        resolve({ exitCode, output: clipped });
      },
    );
  });
}

async function fetchJsonRetry(url, init, retries = 6) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(90_000) });
      const text = await res.text();
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
        await sleep(Math.min(15_000, 2000 * attempt));
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
      }
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(Math.min(15_000, 2000 * attempt));
    }
  }
  throw lastErr;
}

export async function runExternalAgent({
  provider, // 'responses' | 'chat'
  baseUrl,
  apiKey,
  model,
  reasoningEffort = 'low',
  systemPrompt,
  userPrompt,
  cwd,
  env,
  maxTurns = 30,
  maxWallMs = 420_000,
  tracePath = '',
}) {
  const startedAt = Date.now();
  let turns = 0;
  let toolCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let finalText = '';
  let stopReason = 'completed';

  const redact = (value) => {
    for (const secret of [apiKey, env?.LIKESHOP_PASS]) {
      if (secret) value = value.replaceAll(secret, '[redacted]');
    }
    return value;
  };
  const shellEnv = Object.fromEntries(Object.entries(env || process.env).filter(([k, value]) =>
    value !== apiKey && !/API_KEY|ACCESS_TOKEN|SECRET_KEY/i.test(k)));
  const trace = (obj) => {
    if (!tracePath) return;
    fs.mkdirSync(path.dirname(tracePath), { recursive: true });
    fs.appendFileSync(tracePath, `${JSON.stringify({ t_ms: Date.now() - startedAt, ...obj }, (_, value) => typeof value === 'string' ? redact(value) : value)}\n`);
  };

  if (provider === 'responses') {
    const tools = [{
      type: 'function',
      name: 'run_shell',
      description: 'Execute a bash command in the task environment and return exit code + stdout/stderr.',
      parameters: {
        type: 'object',
        properties: { cmd: { type: 'string', description: 'Shell command to run' } },
        required: ['cmd'],
      },
    }];
    const input = [{ role: 'user', content: userPrompt }];

    while (turns < maxTurns && Date.now() - startedAt < maxWallMs) {
      turns += 1;
      const body = {
        model,
        instructions: systemPrompt,
        input,
        store: false,
        reasoning: { effort: reasoningEffort },
        tools,
        max_output_tokens: 2048,
      };
      const resp = await fetchJsonRetry(`${baseUrl.replace(/\/$/, '')}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      });
      promptTokens += Number(resp.usage?.input_tokens || 0);
      completionTokens += Number(resp.usage?.output_tokens || 0);

      const items = Array.isArray(resp.output) ? resp.output : [];
      const calls = items.filter((x) => x.type === 'function_call');
      const texts = items
        .filter((x) => x.type === 'message')
        .flatMap((x) => (Array.isArray(x.content) ? x.content : []))
        .filter((c) => c.type === 'output_text' && c.text)
        .map((c) => c.text);
      if (texts.length > 0) finalText = texts.join('\n');

      trace({ turn: turns, calls: calls.length, text_preview: finalText.slice(0, 300) });
      if (calls.length === 0) break;

      for (const fc of calls) {
        input.push({ type: 'function_call', call_id: fc.call_id, name: fc.name, arguments: fc.arguments });
      }
      for (const fc of calls) {
        toolCalls += 1;
        let cmd = '';
        try { cmd = String(JSON.parse(fc.arguments || '{}').cmd || ''); } catch { cmd = ''; }
        const res = cmd
          ? await execShell(cmd, { cwd, env: shellEnv })
          : { exitCode: 2, output: '[error] missing cmd argument' };
        trace({ turn: turns, tool: fc.name, cmd: cmd.slice(0, 260), exit: res.exitCode, out_preview: res.output.slice(0, 260) });
        input.push({ type: 'function_call_output', call_id: fc.call_id, output: res.output });
      }
    }
    if (turns >= maxTurns) stopReason = 'max_turns';
    if (Date.now() - startedAt >= maxWallMs) stopReason = 'timeout';
  } else if (provider === 'chat') {
    const tools = [{
      type: 'function',
      function: {
        name: 'run_shell',
        description: 'Execute a bash command in the task environment and return exit code + stdout/stderr.',
        parameters: {
          type: 'object',
          properties: { cmd: { type: 'string', description: 'Shell command to run' } },
          required: ['cmd'],
        },
      },
    }];
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];

    while (turns < maxTurns && Date.now() - startedAt < maxWallMs) {
      turns += 1;
      const resp = await fetchJsonRetry(`${baseUrl.replace(/\/$/, '')}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, messages, tools, reasoning_effort: reasoningEffort, max_tokens: 2048 }),
      });
      promptTokens += Number(resp.usage?.prompt_tokens || 0);
      completionTokens += Number(resp.usage?.completion_tokens || 0);

      const msg = resp.choices?.[0]?.message || {};
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (msg.content) finalText = String(msg.content);

      trace({ turn: turns, calls: calls.length, text_preview: finalText.slice(0, 300) });
      messages.push({
        role: 'assistant',
        content: msg.content || '',
        ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      });
      if (calls.length === 0) break;

      for (const tc of calls) {
        toolCalls += 1;
        let cmd = '';
        try { cmd = String(JSON.parse(tc.function?.arguments || '{}').cmd || ''); } catch { cmd = ''; }
        const res = cmd
          ? await execShell(cmd, { cwd, env: shellEnv })
          : { exitCode: 2, output: '[error] missing cmd argument' };
        trace({ turn: turns, tool: tc.function?.name, cmd: cmd.slice(0, 260), exit: res.exitCode, out_preview: res.output.slice(0, 260) });
        messages.push({ role: 'tool', tool_call_id: tc.id, content: res.output });
      }
    }
    if (turns >= maxTurns) stopReason = 'max_turns';
    if (Date.now() - startedAt >= maxWallMs) stopReason = 'timeout';
  } else {
    throw new Error(`Unsupported provider: ${provider}`);
  }

  return {
    model,
    provider,
    turns,
    tool_calls: toolCalls,
    wall_s: Math.round(((Date.now() - startedAt) / 1000) * 10) / 10,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    stop_reason: stopReason,
    final_text: redact(finalText),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log('run-agent.mjs library ready');
}
