// One parameterless human entry loads the bundled skill into the owning Agent's next step.
import { randomUUID } from 'node:crypto';
import { findSkillDir, readSkill } from './runtime.mjs';
import { hostGuidance } from './guidance.mjs';

export const COMMAND_NAME = 'autoskill-v3';

export function registerCommands(ctx) {
  const definition = {
    name: COMMAND_NAME,
    description: '加载 autoSkill v3 技能，随后直接对话描述任务',
    handler: async ({ agent, rawInput, signal }) => {
      try {
        if (rawInput.trim()) return { kind: 'error', text: `/${COMMAND_NAME} 无需参数；加载后直接在对话里描述任务。` };
        if (typeof agent?.inject !== 'function') throw new Error('当前 DSH 宿主不支持技能上下文注入，请检查宿主版本。');
        const cwd = await ctx.workingDirectory.ensure(agent, signal);
        const skill = await ctx.skills.get('autoskill-v3', { scope: agent, cwd, signal }).catch(() => null)
          ?? await readSkill(findSkillDir(), hostGuidance);
        signal?.throwIfAborted();
        if (!skill?.content) throw new Error('autoSkill 技能尚未加载，请检查插件是否已启用。');
        // Agent.inject is the supported non-waking context path; the following user turn consumes the complete skill body.
        agent.inject({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: skill.content }],
          source: { kind: 'skill-invocation', name: skill.name ?? 'autoskill-v3', form: 'instructions' },
        });
        return { kind: 'success', text: '已加载 autoSkill v3 技能。请直接描述要完成的任务。' };
      } catch (error) {
        return { kind: 'error', text: String(error.message ?? error) };
      }
    },
  };
  ctx.effect(() => ctx.commands.register(definition), 'autoskill: /' + definition.name);
}
