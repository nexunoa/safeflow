import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import Home from "./page";

test("トップページに名称と注意書きを表示し、安全を断定する表現を含まない", () => {
  const { container } = render(<Home />);

  expect(
    screen.getByRole("heading", { level: 1, name: "SafeFlow" }),
  ).toBeDefined();
  expect(
    screen.getByText("開発中です。安全を保証するものではありません。"),
  ).toBeDefined();
  expect(
    screen.getByText("緊急時は119番と現場の連絡体制を優先してください。このアプリから通報・連絡はできません。"),
  ).toBeDefined();
  expect(container.textContent).not.toMatch(/安全です|OK/);
});
