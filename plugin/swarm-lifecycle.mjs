import { createHash } from 'node:crypto';
import { hostSessionId } from './host-service.mjs';

const roles = [['worker-a','worker'],['worker-b','worker'],['verifier','verifier']];
const publicName = 'autoskill';
const normalize = (raw) => { try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; } };
const skillMessage = (msg) => msg?.source?.kind === 'skill-invocation' && msg.source.name === publicName;

function matchInvocation(session, event) {
  const data = event.data ?? {};
  let message;
  let call;
  if (event.type === 'agent/inbox/spliced') {
    const added = data.inserted?.find(skillMessage);
    if (!added) return null;
    return {invocation_id:added.id,title:'autoSkill 测试'};
  }
  if (event.type === 'user/message' && skillMessage(data)) message = data;
  else if (event.type === 'tool/ptc-dispatch' && !data.isError && data.name === 'skill' && normalize(data.arguments)?.name === publicName) call = data.subCallId;
  else if (event.type === 'tool/result' && !(data.isError ?? data.result?.isError)) {
    const history = session.snapshotEvents();
    const start = history.findLast((e) => e.seq < event.seq && e.type === 'tool/call' && e.data.callId === data.callId);
    if (start?.data.name !== 'skill' || normalize(start.data.arguments)?.name !== publicName) return null;
    call = data.callId;
  } else return null;
  const events = session.snapshotEvents();
  const origin = events.findLast((e) => e.seq <= event.seq && e.type === 'user/message' && e.data.source?.kind === 'user')?.data;
  const text = origin?.content?.find((c) => c.type === 'text')?.text;
  const title = text && !text.startsWith('/') ? text.trim().slice(0,100) : 'autoSkill 测试';
  // Both the injection and a repeated model load in the same user request identify that request.
  const direct = message && events.some((entry) => entry.type === 'agent/inbox/spliced' && entry.data.inserted?.some((msg) => msg.id === message.id && skillMessage(msg)));
  const source = direct ? message.id : (origin?.source?.rpcId ?? origin?.id ?? message?.id ?? (String(event.seq)+'-'+call));
  return { invocation_id: source, title: title || 'autoSkill 测试' };
}

export function attachSwarmLifecycle(ctx, service) {
  const life = new AbortController();
  const signal = life.signal;
  const pending = new Map();
  const children = new Map();
  const warn = (e) => { if (!signal.aborted) ctx.logger?.warn?.('autoSkill Swarm：'+String(e?.message ?? e)); };

  async function start(root, origin, roster = roles) {
    const session = root.session.id;
    let snapshot = await service.swarm(session, origin.run_id ? {op:'lookup', run_id:origin.run_id} : {op:'start',...origin}, signal);
    const team = snapshot.team;
    if (!team || team.root_session_id !== session) return;
    if (roster === roles && (snapshot.duplicate || origin.run_id) && team.status === 'active') {
      for (const m of snapshot.members.filter((m) => m.role !== 'coordinator')) children.set(m.session_id,{run_id:team.id,member_id:m.id});
      return;
    }
    const request = (args) => service.swarm(session, {run_id:team.id,...args}, signal);
    try {
      await ctx.agentTeams.setEnabled(root, true, signal);
      for (const [name, role] of roster) {
        signal.throwIfAborted();
        const childId = 'autoskill-'+createHash('sha256').update(team.id+':'+name).digest('hex').slice(0,32);
        const catalog = root.session.snapshotEvents().findLast((e) => e.type === 'subagent/catalog' && e.data.childId === childId);
        let bound = snapshot.members.find((m) => m.id === name);
        if (!bound) {
          snapshot = await request({op:'member',name,role,member_session_id:childId,mode:catalog?.data.mode ?? 'continuable',status:'starting'});
          bound = snapshot.members.find((m) => m.id === name);
        }
        children.set(childId,{run_id:team.id,member_id:name});
        if (catalog) {
          if (bound.status === 'starting') await request({op:'status',member_id:name,status:ctx.agents.get(childId)?.status ?? 'idle'});
          continue;
        }
        const work = role === 'verifier'
          ? '接到交付后按原始预期核对该次提交的动作、冷回放和证据，并在 Board 点名提交者与协调者给出结论。'
          : '收到派工后读取工作项并 claim，使用自己的浏览器执行，保存时冷回放，finish 附上实际提交与回放凭据。';
        const activation = await ctx.subagents.startActivation({
          parent:root, provider:'spawn', name:name+'-'+team.id.slice(0,8), childId, label:name, signal, delivery:'parent',
          prompt:[{type:'text',text:'你是 autoSkill 测试团队 '+team.id+' 的 '+name+'。'+work+' 用 autoskill_swarm 查看本团队与发帖。当前先待命，等具体工作项；没有派工时结束本回合。'}],
        });
        await request({op:'status',member_id:name,status:ctx.agents.get(childId)?.status ?? 'active'});
        Promise.resolve(activation.result).catch(warn);
      }
      if (roster === roles) await request({op:'post',kind:'team',request_id:'team-ready',body:'测试团队已就绪。协调者可以指派工作项。'});
      else await request({op:'post',kind:'team',request_id:'join-'+roster[0][0],body:roster[0][0]+' 已加入测试团队。'});
      await request({op:'status',status:'active'});
    } catch (error) {
      if (!signal.aborted) {
        await request({op:'status',status:'blocked'});
        const reason = String(error.message ?? error).slice(0,500);
        await request({op:'post',kind:'blocked',request_id:'setup-'+createHash('sha256').update(reason).digest('hex').slice(0,16),body:'组队受阻：'+reason});
      }
      throw error;
    }
  }

  function enqueue(agent, origin) {
    const id = agent.session.id;
    const last = pending.get(id) ?? Promise.resolve();
    const current = last.then(() => start(agent,origin)).catch(warn);
    pending.set(id,current);
    void current.finally(() => { if (pending.get(id) === current) pending.delete(id); });
    return current;
  }

  ctx.on('session/event',(session,event) => {
    if (signal.aborted) return;
    if (session.header?.parentSession || session.header?.origin === 'subagent') {
      const binding = children.get(session.id);
      if (binding && event.type === 'turn/end' && ['QUOTA','ACCOUNT_QUOTA'].includes(event.data.reason?.error?.code)) {
        void service.swarm(session.id,{op:'status',status:'quota_blocked',...binding},signal).catch(warn);
      }
      return;
    }
    const origin = matchInvocation(session,event);
    const agent = origin && ctx.agents.get(session.id);
    if (agent) enqueue(agent,origin);
  });

  ctx.on('agent/status',({agent,status}) => {
    const binding = children.get(agent?.session?.id);
    if (binding && !signal.aborted) void service.swarm(agent,{op:'status',status,...binding},signal).catch(warn);
  });
  ctx.on('agent/created',({agent}) => {
    if (agent?.session?.header?.parentSession) {
      void service.swarm(agent,{op:'lookup'},signal).then((view) => {
        const me = view.members.find((m) => m.session_id === agent.id);
        if (me && !signal.aborted) children.set(agent.id,{run_id:view.team.id,member_id:me.id});
      }).catch(warn);
    } else if (agent?.session?.snapshotEvents().some((e) => e.type === 'subagent/catalog' || (e.type === 'user/message' && skillMessage(e.data)))) {
      // Only restore existing teams. Installing the plugin must never turn past skill use into new work.
      void service.swarm(agent,{op:'lookup'},signal).then((view) => {
        if (!signal.aborted) for (const team of view.teams.filter((t) => ['starting','active'].includes(t.status))) enqueue(agent,{run_id:team.id});
      }).catch(warn);
    }
  });
  const ensure = async (root,input,requestSignal) => {
    const snapshot = await service.swarm(root,{op:'lookup',run_id:input.run_id},requestSignal);
    if (snapshot.team?.root_session_id !== hostSessionId(root)) throw new Error('只有本轮协调者能调整团队');
    if (snapshot.team.status === 'completed') throw new Error('本轮团队已结束');
    if (input.op === 'invite' && (!/^[a-z][a-z0-9-]{0,29}$/.test(input.name) || typeof input.name !== 'string' || ['verifier','coordinator'].includes(input.name))) throw new Error('成员名须用小写英文、数字或连字符');
    const roster = input.op === 'invite' ? [[input.name,'worker']] : roles;
    const id = hostSessionId(root);
    const last = pending.get(id) ?? Promise.resolve();
    const run = last.then(() => start(root,{run_id:snapshot.team.id},roster));
    pending.set(id,run);
    try { await run; } finally { if (pending.get(id) === run) pending.delete(id); }
    return service.swarm(root,{op:'lookup',run_id:snapshot.team.id},requestSignal);
  };
  service.ensureSwarmMembers = ensure;
  const wait = (id) => pending.get(id);
  service.waitForSwarm = wait;
  const notify = async (sender, snapshot, post, requestSignal) => {
    const id = hostSessionId(sender);
    const resident = typeof sender === 'string' ? ctx.agents.get(id) : sender;
    const source = resident ?? (await ctx.sessionController?.resolveAgent?.(id))?.agent;
    const warnings = [];
    const targets = new Set([...post.recipients,...post.mentions]);
    for (const member of snapshot.members.filter((m) => m.session_id !== id && targets.has(m.id))) {
      try {
        if (!source) throw new Error('发送会话尚未恢复');
        await ctx.subagents.sendMessage(source,member.session_id,[{type:'text',text:'[autoSkill Board #'+post.seq+' · '+snapshot.team.id+' · '+post.author+'] '+post.body}],
          {signal:requestSignal ? AbortSignal.any([signal,requestSignal]) : signal});
      } catch (e) { warnings.push(member.name+' 通知未送达：'+String(e.message ?? e)); }
    }
    if (warnings.length && !signal.aborted) {
      await service.swarm(id,{op:'post',run_id:snapshot.team.id,kind:'delivery_error',request_id:'delivery-warning-'+post.seq,
        body:'第 '+post.seq+' 帖已保存。'+warnings.join('；')},signal);
    }
    return warnings;
  };
  service.notifySwarm = notify;
  ctx.effect(() => () => {
    life.abort();
    children.clear();
    if (service.ensureSwarmMembers === ensure) delete service.ensureSwarmMembers;
    if (service.notifySwarm === notify) delete service.notifySwarm;
    if (service.waitForSwarm === wait) delete service.waitForSwarm;
    return Promise.allSettled([...pending.values()]);
  },'autoskill: swarm lifetime');
}
