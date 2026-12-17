import fs from 'node:fs';
import nodePath from 'node:path';
import type { Tool } from './registry.js';

/** 单个产物文件的大小上限：1 MiB，与平台「答案最多 1 MiB」的约束保持一致 */
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * write_file：把文本写入题目工作目录下的文件。
 *
 * 为什么需要它：
 *   1. Bench 的预检题与部分题目会要求「把结果写入 xxx.txt」，没有写文件工具
 *      就只能交白卷；
 *   2. 路径限制在启动目录内部（拒绝绝对路径、`..` 与符号链接逃逸），
 *      既符合平台的产物校验规则（相对路径、不含 ..），也避免误写系统文件。
 */
export function createWriteFileTool(onWrite?: (relPath: string, content: string) => void): Tool {
  return {
    name: 'write_file',
    description:
      '把文本内容写入当前工作目录下的文件（自动创建必要的子目录）。' +
      '当题目要求生成、保存或导出文件时使用；path 使用相对路径（如 answer.txt 或 reports/result.md），不能包含 ..。',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '相对当前工作目录的文件路径，使用 / 分隔，例如 answer.txt',
        },
        content: {
          type: 'string',
          description: '要写入的完整文本内容',
        },
      },
      required: ['path', 'content'],
    },

    async run(args) {
      const rawPath = String(args.path ?? '').trim();
      const content = String(args.content ?? '');

      if (!rawPath) throw new Error('path 不能为空');
      if (nodePath.isAbsolute(rawPath) || /^[A-Za-z]:[\\/]/.test(rawPath)) {
        throw new Error('path 必须是相对路径');
      }
      const segments = rawPath.split(/[\\/]+/);
      if (segments.some((seg) => seg === '..')) throw new Error('path 不能包含 ..');
      if (segments.some((seg) => seg === '' || seg === '.')) {
        // 允许 a/./b 这类写法，但拒绝空段
        if (segments.some((seg) => seg === '')) throw new Error('path 格式不合法');
      }

      if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
        throw new Error(`文件超过 1 MiB 上限（${Buffer.byteLength(content, 'utf8')} 字节）`);
      }

      const base = process.cwd();
      const abs = nodePath.resolve(base, rawPath);
      const rel = nodePath.relative(base, abs);
      if (!rel || rel.startsWith('..') || nodePath.isAbsolute(rel)) {
        throw new Error('path 超出当前工作目录');
      }

      // 若中间目录是符号链接，解析后再校验一次，防止逃逸
      fs.mkdirSync(nodePath.dirname(abs), { recursive: true });
      const realBase = fs.realpathSync(base);
      const realDir = fs.realpathSync(nodePath.dirname(abs));
      if (realDir !== realBase && !realDir.startsWith(realBase + nodePath.sep)) {
        throw new Error('path 通过符号链接逃逸出工作目录');
      }
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        throw new Error('path 指向的是目录，不能写入');
      }

      fs.writeFileSync(abs, content, 'utf8');
      const normalized = rel.split(nodePath.sep).join('/');
      onWrite?.(normalized, content);
      return `已写入 ${normalized}（${Buffer.byteLength(content, 'utf8')} 字节）`;
    },
  };
}
