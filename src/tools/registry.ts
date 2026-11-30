/**
 * 工具注册表。
 *
 * 设计上对齐 dsh 的 "tool registry" 概念：每个能力都是一个自描述对象
 * （name / description / JSON Schema / 执行函数），运行时统一注册、
 * 统一导出成模型能读的 function schema，agent 循环里按名字派发。
 *
 * 好处是新增工具不需要改动 agent 主循环，只要 register 一行。
 */

export interface ToolContext {
  searchCount: number;
  fetchMaxChars: number;
}

export interface Tool {
  name: string;
  description: string;
  /** JSON Schema，描述该工具的参数 */
  parameters: Record<string, unknown>;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

/** 模型侧看到的 function 声明（OpenAI / DeepSeek 通用格式） */
export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export class ToolRegistry {
  private readonly map = new Map<string, Tool>();

  register(tool: Tool): this {
    if (this.map.has(tool.name)) {
      throw new Error(`工具重复注册: ${tool.name}`);
    }
    this.map.set(tool.name, tool);
    return this;
  }

  get(name: string): Tool | undefined {
    return this.map.get(name);
  }

  all(): Tool[] {
    return [...this.map.values()];
  }

  schema(): ToolSchema[] {
    return this.all().map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }
}
