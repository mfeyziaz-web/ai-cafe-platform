import { describe, expect, it } from "vitest";
import { buildSpecialistCategoryMenu } from "../src/specialist-category-menu";

function categories(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: "category_" + String(index).padStart(3, "0"),
    name: "Category " + index,
    parentId: null,
  }));
}

describe("specialist category menu model", () => {
  it("builds toggle buttons using add/remove actions for selected state", () => {
    const all = categories(2);
    const menu = buildSpecialistCategoryMenu(all, [{
      categoryId: all[1].id,
      categoryName: all[1].name,
      parentCategoryId: null,
    }]);

    expect(menu.replyMarkup.inline_keyboard).toEqual([
      [{ text: "＋ Category 0", callback_data: "sc1:add:category_000:0" }],
      [{ text: "✓ Category 1", callback_data: "sc1:remove:category_001:0" }],
    ]);
    expect(menu.selectedCount).toBe(1);
  });

  it("paginates active categories in stable pages of eight", () => {
    const menu = buildSpecialistCategoryMenu(categories(19), [], 1);
    expect(menu.page).toBe(1);
    expect(menu.pageCount).toBe(3);
    expect(menu.replyMarkup.inline_keyboard).toHaveLength(9);
    expect(menu.replyMarkup.inline_keyboard[0][0].callback_data).toBe("sc1:add:category_008:1");
    expect(menu.replyMarkup.inline_keyboard[8]).toEqual([
      { text: "صفحه قبل", callback_data: "sc1:page:0" },
      { text: "صفحه بعد", callback_data: "sc1:page:2" },
    ]);
  });

  it("clamps pages beyond the last page and handles an empty category list", () => {
    const last = buildSpecialistCategoryMenu(categories(9), [], 99);
    expect(last.page).toBe(1);
    expect(last.replyMarkup.inline_keyboard).toHaveLength(2);
    expect(last.replyMarkup.inline_keyboard[1]).toEqual([
      { text: "صفحه قبل", callback_data: "sc1:page:0" },
    ]);

    const empty = buildSpecialistCategoryMenu([], [], 0);
    expect(empty.pageCount).toBe(1);
    expect(empty.replyMarkup.inline_keyboard).toEqual([]);
  });

  it("ignores duplicate, unsafe, and blank-name category records", () => {
    const menu = buildSpecialistCategoryMenu([
      { id: "category_001", name: "First", parentId: null },
      { id: "category_001", name: "Duplicate", parentId: null },
      { id: "bad", name: "Unsafe ID", parentId: null },
      { id: "category_002", name: "  ", parentId: null },
    ], []);
    expect(menu.totalCategories).toBe(1);
  });

  it("rejects negative and fractional page numbers", () => {
    expect(() => buildSpecialistCategoryMenu(categories(1), [], -1))
      .toThrow("invalid_specialist_category_page");
    expect(() => buildSpecialistCategoryMenu(categories(1), [], 1.5))
      .toThrow("invalid_specialist_category_page");
  });
});
