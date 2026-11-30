import { config } from '../config.js';

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

/** 归一化后的单条搜索结果，所有后端都必须转成这个形状 */
export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  /** 来源后端名，用于展示与加权 */
  source: string;
  /** 在该后端结果中的名次，从 1 开始 */
  rank: number;
  /** 后端自带的原始分数（如有） */
  nativeScore?: number;
}

/** 融合后的结果，额外记录互补信息 */
export interface FusedHit extends SearchHit {
  fusedScore: number;
  /** 命中该条结果的多个后端 */
  sources: string[];
}

export interface SearchBackend {
  name: string;
  /** 是否具备调用条件（例如 Key 是否配置） */
  available(): boolean;
  search(query: string, count: number): Promise<SearchHit[]>;
}

/* ------------------------------------------------------------------ *
 * URL 归一化：融合去重的基础
 * ------------------------------------------------------------------ */

const TRACKING_PARAMS = /^(utm_|ref$|ref_|spm$|from$|share_|fbclid$|gclid$)/i;

export function normalizeUrl(raw: string): string {
  const value = (raw ?? '').trim();
  if (!value) return '';
  try {
    const u = new URL(value);
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
    }
    // 排序 query，保证 ?a=1&b=2 与 ?b=2&a=1 视为同一个 URL
    u.searchParams.sort();
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol}//${u.hostname.toLowerCase()}${path}${u.search}`;
  } catch {
    return value.toLowerCase();
  }
}

/* ------------------------------------------------------------------ *
 * 后端 1：DeepSeek 官方 Search API
 * ------------------------------------------------------------------ */

const deepseekSearch: SearchBackend = {
  name: 'deepseek',
  available: () => config.enableDeepSeekSearch && Boolean(config.apiKey),
  async search(query, count) {
    const res = await fetch(`${config.baseURL}/v1/tools/search`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, count, need_content: false }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      throw new Error(`DeepSeek Search HTTP ${res.status}`);
    }
    const data = (await res.json()) as { results?: any[] };
    return (data.results ?? []).map((r, i) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      // summary 是长摘要（600-800 字），更适合喂给模型；snippet 更适合展示
      snippet: String(r.summary || r.snippet || '').slice(0, 800),
      source: 'deepseek',
      rank: i + 1,
      nativeScore: typeof r.rerank_score === 'number' ? r.rerank_score : undefined,
    }));
  },
};

/* ------------------------------------------------------------------ *
 * 后端 2：Tavily
 * ------------------------------------------------------------------ */

const tavilySearch: SearchBackend = {
  name: 'tavily',
  available: () => Boolean(config.tavilyKey),
  async search(query, count) {
    const body = {
      query,
      max_results: count,
      search_depth: 'basic',
      include_answer: false,
    };
    const call = (extra: Record<string, unknown>) =>
      fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.tavilyKey}`,
        },
        body: JSON.stringify({ ...body, ...extra }),
        signal: AbortSignal.timeout(20000),
      });

    // 新旧两种鉴权方式都试一遍，避免不同时期的 Key 不认
    let res = await call({});
    if (res.status === 401 || res.status === 403) {
      res = await call({ api_key: config.tavilyKey });
    }
    if (!res.ok) {
      throw new Error(`Tavily HTTP ${res.status}`);
    }
    const data = (await res.json()) as { results?: any[] };
    return (data.results ?? []).map((r, i) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.content ?? '').slice(0, 500),
      source: 'tavily',
      rank: i + 1,
      nativeScore: typeof r.score === 'number' ? r.score : undefined,
    }));
  },
};

/* ------------------------------------------------------------------ *
 * 后端 3：Serper（Google 结果）
 * ------------------------------------------------------------------ */

const serperSearch: SearchBackend = {
  name: 'serper',
  available: () => Boolean(config.serperKey),
  async search(query, count) {
    const res = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: {
        'X-API-KEY': config.serperKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ q: query, num: count, hl: 'zh-cn' }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      throw new Error(`Serper HTTP ${res.status}`);
    }
    const data = (await res.json()) as { organic?: any[] };
    return (data.organic ?? []).map((r, i) => ({
      title: String(r.title ?? ''),
      url: String(r.link ?? ''),
      snippet: String(r.snippet ?? '').slice(0, 500),
      source: 'serper',
      rank: i + 1,
    }));
  },
};

export const allBackends: SearchBackend[] = [deepseekSearch, tavilySearch, serperSearch];

/* ------------------------------------------------------------------ *
 * 融合：Reciprocal Rank Fusion (RRF)
 *
 * 各后端的原始分数不可比（DeepSeek 给 0~3 的 rerank_score，
 * Tavily 给 0~1 的 similarity，Serper 压根没有分数）。
 * 因此只使用「名次」做融合：
 *
 *     score(d) = Σ  1 / (K + rank_i(d))       K = 60
 *
 * 一个文档被越多后端排得越靠前，得分越高。这是 IR 领域的标准做法，
 * 比手工加权更稳，也更容易在答辩时讲清楚。
 * ------------------------------------------------------------------ */

const RRF_K = 60;

export function fuse(lists: SearchHit[][], limit: number): FusedHit[] {
  const acc = new Map<string, { hit: SearchHit; score: number; sources: Set<string> }>();

  for (const list of lists) {
    list.forEach((hit, index) => {
      const key = normalizeUrl(hit.url) || hit.title.trim().toLowerCase();
      if (!key) return;

      const rank = hit.rank > 0 ? hit.rank : index + 1;
      const contribution = 1 / (RRF_K + rank);
      const found = acc.get(key);

      if (found) {
        found.score += contribution;
        found.sources.add(hit.source);
        // 摘要取更长的那份，信息量更大
        if ((hit.snippet?.length ?? 0) > (found.hit.snippet?.length ?? 0)) {
          found.hit.snippet = hit.snippet;
        }
        if (!found.hit.title && hit.title) found.hit.title = hit.title;
      } else {
        acc.set(key, {
          hit: { ...hit, rank },
          score: contribution,
          sources: new Set([hit.source]),
        });
      }
    });
  }

  return [...acc.values()]
    .map((v) => ({
      ...v.hit,
      fusedScore: Number(v.score.toFixed(5)),
      sources: [...v.sources],
    }))
    .sort((a, b) => b.fusedScore - a.fusedScore || a.rank - b.rank)
    .slice(0, limit);
}

/* ------------------------------------------------------------------ *
 * 并行调度
 * ------------------------------------------------------------------ */

export interface SearchAggregate {
  query: string;
  hits: FusedHit[];
  /** 成功返回结果的后端 */
  used: string[];
  /** 失败的后端与原因，用于降级提示 */
  errors: string[];
}

export async function searchAll(query: string, count: number): Promise<SearchAggregate> {
  const backends = allBackends.filter((b) => b.available());
  if (backends.length === 0) {
    throw new Error(
      '没有可用的搜索后端：请至少配置 DEEPSEEK_API_KEY / TAVILY_API_KEY / SERPER_API_KEY 之一',
    );
  }

  const settled = await Promise.allSettled(backends.map((b) => b.search(query, count)));

  const lists: SearchHit[][] = [];
  const used: string[] = [];
  const errors: string[] = [];

  settled.forEach((result, i) => {
    const backend = backends[i]!;
    if (result.status === 'fulfilled') {
      if (result.value.length > 0) {
        lists.push(result.value);
        used.push(`${backend.name}(${result.value.length})`);
      } else {
        errors.push(`${backend.name}: 无结果`);
      }
    } else {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      errors.push(`${backend.name}: ${reason}`);
    }
  });

  return { query, hits: fuse(lists, count), used, errors };
}
