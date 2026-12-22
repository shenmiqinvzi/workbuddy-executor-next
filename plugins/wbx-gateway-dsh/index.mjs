import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const PROVIDER_NAME = "wbx-gateway";
const SKILL_NAME = "wbx-gateway";
const SKILL_DESCRIPTION =
  "通过 MCP stdio 或 Node CLI 操作本地 WorkBuddy Executor（WBX）网关：读取健康、模型与工作空间，创建任务，跟踪执行，处理取消、确认停止、返工、验收与审查，并导出任务事件。";
const SKILL_WHEN_TO_USE =
  "当用户要使用、接入或排查 WorkBuddy Executor / wbx 网关，或需要以本地持久化队列执行任务、通过 MCP 暴露任务工具时使用。";

const SKILL_BODY_URL = new URL("./skill/SKILL.md", import.meta.url);
const RESOURCE_BASE = {
  kind: "directory",
  path: fileURLToPath(new URL("./skill/", import.meta.url)),
};

const CANDIDATE = {
  name: SKILL_NAME,
  description: SKILL_DESCRIPTION,
  whenToUse: SKILL_WHEN_TO_USE,
  invocation: {
    modelInvocable: true,
    userInvocable: true,
  },
  provider: PROVIDER_NAME,
  source: "bundled",
  resourceBase: RESOURCE_BASE,
  rank: 600,
  locator: SKILL_BODY_URL,
};

function withoutFrontmatter(markdown) {
  if (!markdown.startsWith("---")) return markdown.trimStart();
  const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);
  return (match ? markdown.slice(match[0].length) : markdown).trimStart();
}

const provider = {
  name: PROVIDER_NAME,
  list: () => Promise.resolve([CANDIDATE]),
  async get(candidate) {
    if (!candidate || candidate.name !== SKILL_NAME) return undefined;
    const markdown = await readFile(SKILL_BODY_URL, "utf8");
    return {
      name: SKILL_NAME,
      description: SKILL_DESCRIPTION,
      whenToUse: SKILL_WHEN_TO_USE,
      invocation: CANDIDATE.invocation,
      provider: PROVIDER_NAME,
      source: CANDIDATE.source,
      resourceBase: RESOURCE_BASE,
      content: withoutFrontmatter(markdown),
    };
  },
};

/** Cordis plugin name. */
export const name = "wbx-gateway-dsh";

/** Service required by this bundled skill provider. */
export const inject = ["skills"];

/** Register the wbx-gateway skill provider on the DeepSeek Harness skills service. */
export function apply(ctx) {
  ctx.skills.registerProvider(() => provider);
}
