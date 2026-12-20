// アイコン（192px・512px の PNG）。next/og の ImageResponse で生成する（確認用）。
import { ImageResponse } from "next/og";
import { isProductionDeployment, notFoundResponse } from "../../_lib/http";

export const dynamic = "force-dynamic";

const SIZES = new Map([
  ["192", 192],
  ["512", 512],
]);

export async function GET(
  _request: Request,
  ctx: RouteContext<"/spike/device-check/icon/[size]">,
): Promise<Response> {
  if (isProductionDeployment()) return notFoundResponse();
  const px = SIZES.get((await ctx.params).size);
  if (!px) return notFoundResponse();
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: "#1E40AF",
          color: "#FFFFFF",
        }}
      >
        <div style={{ fontSize: px * 0.42, fontWeight: 700, lineHeight: 1 }}>
          SF
        </div>
        <div style={{ fontSize: px * 0.14, marginTop: px * 0.04, lineHeight: 1 }}>
          TEST
        </div>
      </div>
    ),
    {
      width: px,
      height: px,
      headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
    },
  );
}
