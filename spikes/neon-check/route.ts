// Neon 実環境の確認用エンドポイント（使い捨て。docs/spikes/SPIKE_NEON.md）。
// 2026-12-20 に src/app/spike/neon-check/route.ts として Preview で1回実行し、結果を記録したあと、
// デプロイされないようこの場所に移した。再実行するときは src/app/spike/neon-check/ に戻す（SPIKE_NEON.md §6）。
// - Vercel の Preview 環境でだけ動く（それ以外は 404）。Preview の URL は Vercel のログインで保護されている
// - ?run=1 を付けたときだけ DB に接続する（付けなければ説明だけ返す）
// - 結果に接続文字列・ホスト名・パスワードは含めない
import { describeHost, runNeonChecks } from "./checks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const NO_STORE = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } as const;

export async function GET(request: Request): Promise<Response> {
  if (process.env.VERCEL_ENV !== "preview") {
    return new Response("Not Found", { status: 404, headers: NO_STORE });
  }
  const run = new URL(request.url).searchParams.get("run") === "1";
  const pooledUrl = process.env.DATABASE_URL;
  const unpooledUrl = process.env.DATABASE_URL_UNPOOLED;
  const base = {
    purpose: "Neon 実環境の確認（SPIKE_NEON.md）。?run=1 で実行",
    vercelEnv: process.env.VERCEL_ENV,
    functionRegion: process.env.VERCEL_REGION ?? null,
    commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    envPresent: {
      DATABASE_URL: Boolean(pooledUrl),
      DATABASE_URL_UNPOOLED: Boolean(unpooledUrl),
    },
  };
  if (!run) {
    return Response.json(base, { headers: NO_STORE });
  }
  if (!pooledUrl || !unpooledUrl) {
    return Response.json({ ...base, error: "DATABASE_URL / DATABASE_URL_UNPOOLED が未設定" }, { status: 500, headers: NO_STORE });
  }
  const startedAt = new Date().toISOString();
  const checks = await runNeonChecks({ pooledUrl, unpooledUrl });
  return Response.json(
    {
      ...base,
      startedAt,
      finishedAt: new Date().toISOString(),
      databaseHost: { pooled: describeHost(pooledUrl), unpooled: describeHost(unpooledUrl) },
      checks,
    },
    { headers: NO_STORE },
  );
}
