// スパイク②③専用の Vitest 設定。ルートの vitest.config.mts（CI の npm test）とは別。
// 実行: bash spikes/auth-rls/scripts/pg-up.sh && npx vitest run --config spikes/auth-rls/vitest.config.mts
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: fileURLToPath(new URL(".", import.meta.url)),
    environment: "node",
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    // 1つの DB を共有するため、ファイルは順番に実行する
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
