import { expect, test } from "@playwright/test";

test("トップページが表示される", async ({ page }) => {
  await page.goto("/");

  await expect(page).toHaveTitle("SafeFlow");
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  await expect(
    page.getByRole("heading", { level: 1, name: "SafeFlow" }),
  ).toBeVisible();
  await expect(
    page.getByText("開発中です。安全を保証するものではありません。"),
  ).toBeVisible();
  await expect(
    page.getByText("緊急時は119番と現場の連絡体制を優先してください。このアプリから通報・連絡はできません。"),
  ).toBeVisible();
});
