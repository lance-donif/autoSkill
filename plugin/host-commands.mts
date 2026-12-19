// Loads the registered skill into the owning Agent's next step, optionally carrying an inline task prompt.
import { randomUUID } from 'node:crypto';

interface CommandAgent {
  inject?: (message: {
    id: string;
    role: string;
    content: Array<{ type: string; text: string }>;
    source: { kind: string; name: string; form: string };
  }) => void;
}

interface CommandHandlerInput {
  agent?: CommandAgent;
  rawInput?: unknown;
  signal?: AbortSignal;
}

interface CommandSkill {
  content?: string;
  invocation?: { userInvocable?: boolean };
}

interface CommandResult {
  kind: 'success' | 'error';
  text: string;
}

interface CommandDefinition {
  name: string;
  description: string;
  handler: (input: CommandHandlerInput) => Promise<CommandResult>;
}

export interface CommandHostContext {
  workingDirectory: {
    ensure: (agent: CommandAgent, signal?: AbortSignal) => Promise<string>;
  };
  skills: {
    get: (name: string, options: { scope: CommandAgent; cwd: string; signal?: AbortSignal }) => Promise<CommandSkill | null | undefined>;
  };
  commands: {
    register: (definition: CommandDefinition) => unknown;
  };
  effect: (fn: () => unknown, label?: string) => void;
}

export function registerCommands(ctx: CommandHostContext): void {
  const definition: CommandDefinition = {
    name: 'autoskill-use', description: '加载 autoSkill 技能，可直接附带任务描述或随后对话描述任务',
    handler: async ({ agent, rawInput, signal }) => {
      try {
        const inlineTask = typeof rawInput === 'string' ? rawInput.trim() : '';
        if (!agent || typeof agent.inject !== 'function') throw new Error('当前 DSH 宿主不支持技能上下文注入，请检查宿主版本。');
        const cwd = await ctx.workingDirectory.ensure(agent, signal);
        const skill = await ctx.skills.get('autoskill', { scope: agent, cwd, signal });
        signal?.throwIfAborted();
        if (!skill?.content || skill.invocation?.userInvocable === false) throw new Error('autoSkill 技能尚未加载，请检查插件是否已启用。');
        // Agent.inject is the supported non-waking context path; the following user turn consumes the complete skill body.
        agent.inject({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: skill.content }],
          source: { kind: 'skill-invocation', name: 'autoskill', form: 'instructions' } });
        if (inlineTask) {
          agent.inject({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: inlineTask }],
            source: { kind: 'skill-invocation', name: 'autoskill', form: 'task' },
          });
          return { kind: 'success', text: '已加载 autoSkill 技能并带入任务描述，准备执行。' };
        }
        return { kind: 'success', text: '已加载 autoSkill 技能。请直接描述要完成的任务。' };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { kind: 'error', text: message };
      }
    },
  };
  ctx.effect(() => ctx.commands.register(definition), 'autoskill: /' + definition.name);
}
