// Next.js の Route Handler に Better Auth を載せる最小形（B8）。
// 本実装では src/app/api/auth/[...all]/route.ts に置く想定（スパイクでは src/app を変更しない）。
// 環境変数名は ARCHITECTURE.md / SECURITY.md §9.1 の例に合わせた。値はコードに書かない。
import { toNextJsHandler } from "better-auth/next-js";
import { createSpikeAuth, type SpikeAuth } from "../auth/auth";
import { createPool } from "../db/pool";

let auth: SpikeAuth | undefined;

function getAuth(): SpikeAuth {
  if (!auth) {
    const required = ["DATABASE_URL_AUTH", "BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "IP_HASH_KEY"] as const;
    for (const name of required) {
      if (!process.env[name]) throw new Error(`missing env ${name}`);
    }
    auth = createSpikeAuth({
      // プールはモジュールの最上位（初回）で1回だけ作る。本実装では attachDatabasePool も使う
      pool: createPool(process.env.DATABASE_URL_AUTH!),
      secret: process.env.BETTER_AUTH_SECRET!,
      baseURL: process.env.BETTER_AUTH_URL!,
      ipHashKey: process.env.IP_HASH_KEY!,
    });
  }
  return auth;
}

// 遅延初期化：ビルド時に環境変数がなくても import できるようにする
const handler = toNextJsHandler((request: Request) => getAuth().handler(request));

export const GET = handler.GET;
export const POST = handler.POST;
