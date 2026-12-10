import { createHash, randomUUID } from 'node:crypto';
import { transaction, withConnection } from './database.mjs';

function required(value, field, max = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Swarm 参数无效：' + field);
  return value.trim();
}

function decode(row) {
  return { seq:row.seq, author:row.author, body:row.body, at:row.at, kind:row.kind,
    recipients: JSON.parse(row.recipients), mentions: JSON.parse(row.mentions) };
}

// Browsers belong to the host member even after the plugin process restarts.
export function swarmBrowserSession(session, supplied, options = {}) {
  if (!session) return supplied;
  const member = withConnection((db) => db.prepare("SELECT 1 FROM swarm_members WHERE session_id=? AND role!='coordinator'").get(session), {...options,readOnly:true});
  if (!member) return supplied;
  const owned = 'dsh-'+createHash('sha256').update(session).digest('hex').slice(0,12);
  if (supplied && supplied !== owned) throw new Error('该浏览器不属于当前 Swarm 成员');
  return owned;
}

export function swarmAssignment(session, requested, options = {}) {
  if (!session) return null;
  return withConnection((db) => {
    const me = db.prepare("SELECT * FROM swarm_members WHERE session_id=? AND role!='coordinator'").get(session);
    if (!me) return null;
    if (me.role !== 'worker') throw new Error('验真人通过独立会话审证，不能代替 worker 提交');
    const items = db.prepare("SELECT id,version FROM swarm_items WHERE run_id=? AND assignee=? AND status='in_progress'").all(me.run_id,me.id);
    const current = requested ? items.find((i) => i.id === requested) : items.length === 1 && items[0];
    if (!current) throw new Error('先领取本工作项；多个在办项需在 payload 指定 swarm_item_id');
    return {run_id:me.run_id,item_id:current.id,version:current.version};
  },{...options,readOnly:true});
}

export function swarmRequest(input, options = {}) {
  const session = required(input.session_id, 'session_id');
  return withConnection((db) => transaction(db, () => {
    const one = (sql, ...args) => db.prepare(sql).get(...args);
    const all = (sql, ...args) => db.prepare(sql).all(...args);
    const run = (sql, ...args) => db.prepare(sql).run(...args);
    const now = new Date().toISOString();
    let runId = input.run_id;
    let duplicate = false;
    let event = null;
    if (input.op === 'start') {
      const key = required(input.invocation_id, 'invocation_id');
      const found = one('SELECT id FROM swarm_runs WHERE root_session_id=? AND invocation_id=?', session, key);
      const child = one("SELECT run_id FROM swarm_members WHERE session_id=? AND role!='coordinator'", session);
      runId = child?.run_id ?? found?.id;
      if (runId) duplicate = true;
      else {
        runId = randomUUID();
        run('INSERT INTO swarm_runs(id,root_session_id,invocation_id,title,created_at) VALUES(?,?,?,?,?)',
          runId, session, key, required(input.title ?? 'autoSkill 测试', 'title', 512), now);
        run("INSERT INTO swarm_members VALUES(?,'coordinator','coordinator','coordinator',?,NULL,'root','active')", runId, session);
      }
    }
    const teams = all('SELECT r.id,r.title,r.status FROM swarm_runs r JOIN swarm_members m ON m.run_id=r.id WHERE m.session_id=? ORDER BY r.rowid DESC', session);
    runId ??= teams[0]?.id;
    if (!runId && input.op === 'lookup') return { team: null, teams, members: [], posts: [], items: [] };
    const me = one('SELECT * FROM swarm_members WHERE run_id=? AND session_id=?', runId ?? '', session);
    if (!me) throw new Error('该会话不属于此 Swarm');
    const member = (id) => one('SELECT * FROM swarm_members WHERE run_id=? AND id=?', runId, id);
    const owner = () => { if (me.role !== 'coordinator') throw new Error('此操作限当前协调者'); };
    const fingerprint = () => createHash('sha256').update(JSON.stringify(Object.keys(input).sort()
      .filter((key) => input[key] !== undefined && !['run_id','session_id'].includes(key))
      .map((key) => [key,input[key]]))).digest('hex');
    function addPost(requestId, body, recipients, mentions, kind) {
      const seq = one('SELECT COALESCE(MAX(seq),0)+1 AS n FROM swarm_posts WHERE run_id=?', runId).n;
      const checked = (ids) => {
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !member(id))) throw new Error('收件人或提及的成员不属于此团队');
        return [...new Set(ids)];
      };
      const implicit = [...body.matchAll(/@([\w-]+)/g)].map((match) => match[1]).filter((id) => member(id));
      const targets = checked(recipients);
      const links = checked([...checked(mentions), ...implicit]);
      run('INSERT INTO swarm_posts VALUES(?,?,?,?,?,?,?,?,?,?)', runId, seq, me.id, JSON.stringify(targets), JSON.stringify(links), body, now, kind, requestId,fingerprint());
      event = { seq, author: me.id, recipients: targets, mentions: links, body, at: now, kind };
    }
    if (input.op === 'member') {
      owner();
      const name = required(input.name, 'name');
      const sessionId = required(input.member_session_id, 'member_session_id');
      if (!['worker','verifier'].includes(input.role) || name === 'coordinator') throw new Error('无效成员角色');
      const old = member(name);
      if (old && (old.session_id !== sessionId || old.role !== input.role)) throw new Error('成员绑定冲突');
      if (!old) run('INSERT INTO swarm_members VALUES(?,?,?,?,?,?,?,?)', runId, name, name, input.role, sessionId, session, input.mode ?? 'continuable', input.status ?? 'starting');
    } else if (input.op === 'status') {
      const status = required(input.status, 'status');
      if (input.member_id) {
        if (me.id !== input.member_id) owner();
        if (!member(input.member_id)) throw new Error('缺少指定成员');
        run('UPDATE swarm_members SET status=? WHERE run_id=? AND id=?', status, runId, input.member_id);
      } else {
        owner();
        run('UPDATE swarm_runs SET status=? WHERE id=?', status, runId);
      }
    } else if (['post','task','close'].includes(input.op)) {
      const key = required(input.request_id, 'request_id');
      const previous = one('SELECT * FROM swarm_posts WHERE run_id=? AND author=? AND request_id=?', runId, me.id, key);
      if (previous) {
        if (previous.fingerprint !== fingerprint()) throw new Error('同一请求号已用于不同的 Swarm 操作');
        duplicate = true;
        event = decode(previous);
      } else if (input.op === 'close') {
        owner();
        const open = one("SELECT id FROM swarm_items WHERE run_id=? AND status NOT IN ('approved','bug','blocked')",runId);
        if (open) throw new Error('仍有待完成或待审证的工作项：'+open.id);
        run("UPDATE swarm_runs SET status='completed' WHERE id=?",runId);
        addPost(key, '协调者结束了本轮测试。', [], [], 'completed');
      } else if (one('SELECT status FROM swarm_runs WHERE id=?',runId).status === 'completed') {
        throw new Error('本轮 Swarm 已结束');
      } else if (input.op === 'post') {
        addPost(key, required(input.body, 'body', 16000), input.recipients ?? [], input.mentions ?? [], input.kind ?? 'message');
      } else {
        const id = required(input.item_id, 'item_id');
        const item = one('SELECT * FROM swarm_items WHERE run_id=? AND id=?', runId, id);
        const next = input.assignee;
        if (input.action === 'assign') {
          owner();
          if (item || member(required(next,'assignee'))?.role !== 'worker') throw new Error('工作项已存在或负责人无效');
          const title = required(input.title,'title',512);
          const expected = required(input.expected,'expected',8192);
          run("INSERT INTO swarm_items VALUES(?,?,?,?,?,1,'assigned')", runId,id,title,expected,next);
          addPost(key, '派工 '+id+' · '+title+'\n预期：'+expected, [next],[next],'assign');
        } else {
          if (!item || item.version !== input.version) throw new Error('工作项或指派版本已变化');
          let targets;
          if (input.action === 'review') {
            if (me.role !== 'verifier' || me.id === item.assignee || item.status !== 'submitted') throw new Error('此项需由独立验真人核对');
            const outcome = input.outcome;
            if (!['approved','returned','bug','blocked'].includes(outcome)) throw new Error('请明确审证结论');
            const detail = required(input.body,'body',16000);
            run('UPDATE swarm_items SET status=? WHERE run_id=? AND id=?',outcome,runId,id);
            addPost(key,'审证 '+id+' · '+outcome+'\n'+detail,[item.assignee,'coordinator'],[item.assignee,'coordinator'],'review');
          } else if (input.action === 'reassign') {
            owner();
            if (member(required(next,'assignee'))?.role !== 'worker') throw new Error('负责人无效');
            run("UPDATE swarm_items SET assignee=?,version=version+1,status='assigned' WHERE run_id=? AND id=?",next,runId,id);
            targets = [next];
          } else {
            const statuses = {claim:['assigned','in_progress'], finish:['in_progress','submitted']};
            const transition = statuses[input.action];
            if (!transition || me.id !== item.assignee || item.status !== transition[0]) throw new Error('当前成员或工作项状态不允许该操作');
            run('UPDATE swarm_items SET status=? WHERE run_id=? AND id=?',transition[1],runId,id);
            targets = input.action === 'finish' && member('verifier') ? ['verifier'] : ['coordinator'];
          }
          if (targets) addPost(key, ({claim:'领取',finish:'提交审证',reassign:'改派'})[input.action]+' '+id+' · '+item.title+(input.body?'\n'+required(input.body,'body',16000):''),targets,targets,input.action);
        }
      }
    } else if (!['lookup','start'].includes(input.op)) throw new Error('未知 Swarm 操作');
    return { team: one('SELECT id,title,root_session_id,status FROM swarm_runs WHERE id=?',runId), teams,
      members: all('SELECT * FROM swarm_members WHERE run_id=? ORDER BY rowid',runId),
      items: all('SELECT * FROM swarm_items WHERE run_id=? ORDER BY rowid',runId),
      posts: all('SELECT * FROM swarm_posts WHERE run_id=? ORDER BY seq',runId).map(decode), duplicate, event };
  },{immediate:input.op !== 'lookup'}), {...options,readOnly:input.op === 'lookup'});
}
