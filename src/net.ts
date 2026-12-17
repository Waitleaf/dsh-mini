import fs from 'node:fs';
import tls from 'node:tls';
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';

/**
 * 网络层：让所有出站请求都能走 HTTP(S)_PROXY，并信任临时代理注入的 CA。
 *
 * 为什么需要这一层：
 *   1. Node 内置的 fetch 不读 HTTP_PROXY / HTTPS_PROXY。Harness Bench 的 Runner
 *      会要求「通过临时代理完成模型调用」并通过预检，直连会直接失败。
 *   2. Runner 的临时代理使用临时 CA，通常通过 NODE_EXTRA_CA_CERTS / SSL_CERT_FILE
 *      注入；把额外证书显式并入 ca 列表，避免 TLS 因证书不受信而中断。
 *   3. 没有代理、也没有额外证书时保持原生 fetch，不改变原来的行为。
 */

function readExtraCa(): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of ['SSL_CERT_FILE', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS']) {
    const file = (process.env[name] ?? '').trim();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    try {
      const pem = fs.readFileSync(file, 'utf8');
      if (pem.includes('BEGIN CERTIFICATE')) out.push(pem);
    } catch {
      // 文件不存在 / 不可读时忽略：不影响系统根证书
    }
  }
  return out;
}

const proxyEnv = Boolean(
  process.env.HTTPS_PROXY || process.env.https_proxy ||
  process.env.HTTP_PROXY || process.env.http_proxy,
);

const extraCa = readExtraCa();

let dispatcher: Agent | EnvHttpProxyAgent | undefined;

if (proxyEnv || extraCa.length > 0) {
  // 显式传 ca 会覆盖默认信任列表，必须把内置根证书一起并入
  const ca = extraCa.length > 0 ? [...tls.rootCertificates, ...extraCa] : undefined;

  if (proxyEnv) {
    // EnvHttpProxyAgent 自动读取 http_proxy / https_proxy / no_proxy
    dispatcher = new EnvHttpProxyAgent(
      ca ? { requestTls: { ca }, proxyTls: { ca } } : {},
    );
  } else {
    dispatcher = new Agent(ca ? { connect: { ca } } : {});
  }
}

export function hasProxy(): boolean {
  return proxyEnv;
}

/** 全局 fetch 的代理感知版本；返回值与原生 Response 接口一致 */
export async function netFetch(
  input: string | URL,
  init?: Record<string, unknown>,
): Promise<Response> {
  if (!dispatcher) return fetch(input, init as RequestInit);
  const res = await undiciFetch(input as any, { ...(init as any), dispatcher });
  return res as unknown as Response;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
