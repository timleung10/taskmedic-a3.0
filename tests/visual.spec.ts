import { test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

test.describe("visual snapshots", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("list view collapsed and expanded", async ({ page }) => {
    fs.mkdirSync(path.join(process.cwd(), "test-results/ui"), { recursive: true });
    await page.addInitScript(() => {
      const fixed = new Date("2030-01-01T12:00:00Z").valueOf();
      Date.now = () => fixed;
    });

    await page.goto("/");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addStyleTag({ content: "* { caret-color: transparent !important; }" });

    await page.evaluate(() => {
      indexedDB.deleteDatabase("keyval-store");
    });
    await page.reload();
    await page.getByTestId("open-add").click();
    await page.getByTestId("add-summary").fill("AMU · Bed 12");
    await page.getByTestId("add-task-input").fill("Bloods");
    await page.getByTestId("add-draft-task").click();
    await page.getByTestId("add-task-input").fill("Fluids");
    await page.getByTestId("add-draft-task").click();
    await page.getByRole("button", { name: "Add job" }).click();

    const listView = page.getByTestId("list-view");
    await listView.waitFor({ state: "visible" });
    await page.screenshot({ path: "test-results/ui/home-collapsed.png", fullPage: true });

    const firstCard = page.locator('[data-testid^="item-card-"]').first();
    await firstCard.click();
    await firstCard.waitFor({ state: "visible" });
    await firstCard.evaluate((el) => {
      if (!el.classList.contains("is-expanded")) throw new Error("Card did not expand");
    });
    await page.screenshot({ path: "test-results/ui/home-expanded.png", fullPage: true });
  });

  test("custom reorder state screenshot", async ({ page }) => {
    fs.mkdirSync(path.join(process.cwd(), "test-results/ui"), { recursive: true });
    await page.goto("/");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => {
      indexedDB.deleteDatabase("keyval-store");
    });
    await page.reload();

    await page.getByTestId("open-add").click();
    await page.getByTestId("add-summary").fill("Alpha card");
    await page.getByRole("button", { name: "Add job" }).click();

    await page.getByTestId("open-add").click();
    await page.getByTestId("add-summary").fill("Beta card");
    await page.getByRole("button", { name: "Add job" }).click();

    await page.getByTestId("toggle-filters").click();
    await page.getByTestId("filter-sort").selectOption("custom");

    const firstHandle = page.locator('[data-testid^="card-drag-"]').first();
    const dragHandle = await firstHandle.elementHandle();
    if (!dragHandle) throw new Error("Card handle missing");
    const box = await firstHandle.boundingBox();
    if (!box) throw new Error("Card box missing");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    await dragHandle.dispatchEvent("pointerdown", { pointerId: 1, pointerType: "touch", clientX: x, clientY: y });
    await dragHandle.dispatchEvent("pointermove", { pointerId: 1, pointerType: "touch", clientX: x, clientY: y + 360 });
    await page.screenshot({ path: "test-results/ui/custom-reorder-drag.png", fullPage: true });
    await dragHandle.dispatchEvent("pointerup", { pointerId: 1, pointerType: "touch", clientX: x, clientY: y + 360 });
  });
});
