const operations = ['lookup', 'post', 'assign', 'reassign', 'claim', 'finish', 'review', 'invite', 'resume', 'close'];
const writable = new Set(['op','run_id','request_id','body','mentions','recipients','item_id','assignee','title','expected','version','outcome','name']);

export async function interactSwarm(service, session, input, signal) {
  if (!operations.includes(input.op) || Object.keys(input).some((key) => !writable.has(key))) throw new Error('Swarm 操作或参数无效');
  if (input.op !== 'lookup' && !input.request_id?.trim()) throw new Error('Swarm 写操作需要 request_id');
  if (['invite','resume'].includes(input.op)) {
    if (!service.ensureSwarmMembers) throw new Error('宿主团队服务未就绪');
    return service.ensureSwarmMembers(session,input,signal);
  }
  const args = ['post','lookup','close'].includes(input.op) ? input : { ...input, action: input.op, op: 'task' };
  await service.waitForSwarm?.(typeof session === 'string' ? session : session.session.id);
  const snapshot = await service.swarm(session, args, signal);
  if (snapshot.event && !snapshot.duplicate && service.notifySwarm) {
    const warnings = await service.notifySwarm(session, snapshot, snapshot.event, signal);
    if (warnings?.length) return { ...snapshot, warnings };
  }
  return snapshot;
}

export function registerSwarmTool(ctx, service) {
  const str = {type:'string'};
  const ids = {type:'array',items:str};
  const definition = {
    name: 'autoskill_swarm',
    description: '查看当前测试团队、公开发帖和指派工作。协调者可 invite 增加具名 worker，再 assign；组队受阻后 resume 重试。worker 按 item_id 和 version 领取或交付，verifier 在独立会话核对原始预期与冷回放，用 review 写入 outcome 与审证依据 body。正文 @成员名 或 mentions 触发定向通知。',
    parameters: {type:'object', properties:{op:{type:'string',enum:operations}, run_id:str,request_id:str,body:str,mentions:ids,recipients:ids,item_id:str,name:str,assignee:str,title:str,expected:str,version:{type:'integer'},outcome:{type:'string',enum:['approved','returned','bug','blocked']}}, required:['op'],additionalProperties:false},
    output: {schema:{type:'object',properties:{},additionalProperties:true},render:(_args, data) => [{
      type:'text', text:JSON.stringify({team:data.team,members:data.members,items:data.items,
        posts:data.posts.slice(-15),event:data.event,warnings:data.warnings,duplicate:data.duplicate})
    }]},
    execute: (input, exec) => interactSwarm(service, exec.agent, input, exec.signal),
  };
  ctx.effect(() => ctx.tools.register(definition), 'autoskill: swarm');
}
