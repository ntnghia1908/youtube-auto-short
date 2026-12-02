# Task: RND-wide-panels — Khung chữ rộng, chữ to (Short D2, khai thị KT-C)

## Status / Approval

- Status: READY
- Type: FEATURE
- Change class: S1 — đổi kích thước khung / cỡ chữ render (sửa đổi `docs/decisions/CP7-render-contract.md`); Short qua `[render]` của `config.toml` (không track), khai thị qua hằng số `KHAITHI_LAYOUT`
- Owner: HUMAN LEAD
- Execution profile: dual-agent
- Orchestrator: claude-code — sửa `config.toml` (Short D2), review, full suite, render thử 1 Short + 1 khai thị thật cho HUMAN LEAD xem
- Implementer: codex
- Human Lead: HUMAN LEAD
- Authorization mode: task
- Authorization source: HUMAN LEAD 2026-12-02 xem ảnh mẫu, "Chọn D2, KTC" (Short D2; khai thị KT-C)
- Parallel group: —
- Owned paths: `src/auto_short/render/plan.py` (`KHAITHI_LAYOUT`, `KHAITHI_LAYOUT_NAME`), `config.example.toml` (ví dụ `[render]`), `docs/decisions/CP7-render-contract.md` (đoạn sửa đổi), test render liên quan, contract này
- Dependencies: CP7 / CP8.14 / CP8.21 D1 — đã merge
- Base commit / branch: `cb101df` / `feature/rnd-panels-wide`
- Human Lead approval: accepted 2026-12-02 ("Chọn D2, KTC")
- Implementation authorized: YES

## Goal

Chữ trên khung vàng to hơn, khung rộng gần hết chiều ngang, viền vàng mỏng hơn, theo ảnh mẫu HUMAN LEAD đã chọn.

## Authority / key decisions

- **W1 Short (D2)** — giá trị `[render]` (W = 1080):
  `header_panel_width 0.94`, `header_panel_height 0.145`, `header_font_size 0.06`,
  `title_panel_width 0.94`, `title_panel_height 0.17`, `title_font_size 0.085`,
  `panel_padding_x 0.015`, `panel_padding_y 0.012`. Các key khác giữ nguyên.
  Mẫu: header CƯT 53 px (2 dòng), title 92 px (2–3 dòng, panel tối đa 316 px).
- **W2 khai thị (KT-C)** — `KHAITHI_LAYOUT`: `header_panel_width 0.94`, `header_panel_height 0.24`, `header_font_size 0.07`, `title_panel_width 0.94`, `title_panel_height 0.22`, `title_font_size 0.095`; `video_height 1.12`, `gap_header_video 0.005`, `KHAITHI_GAP_VIDEO_TITLE` giữ nguyên. Padding lấy từ `[render]` (W1). `KHAITHI_LAYOUT_NAME` đổi tên mới (vd. `khaithi-kt-c`) để hash khai thị đổi.
- **W3** chỉ video render từ nay (hoặc khi tập chạy lại) đổi; bản đã render / đã upload giữ nguyên byte; không tự render lại hàng loạt.
- Mặc định `RenderConfig` trong `config.py` **không** đổi (W1 là cấu hình của HUMAN LEAD trong `config.toml`; `config.example.toml` ghi ví dụ).

- **W4 (Amendment A, HUMAN LEAD 2026-12-02 "render lại phần thumbnail đầu mỗi video tăng thêm 2s … kịp đọc tiêu đề")**: ảnh thumbnail đầu video `render/intro.py` `INTRO_SECONDS` 3 → 5 s (Short, khai thị và nơi khác dùng chung hằng số này); fade giữ nguyên. Owned paths thêm `src/auto_short/render/intro.py` + test intro liên quan.
- **W1 ghi chú**: `config.example.toml` phải bằng mặc định `RenderConfig` (test `test_example_config_*`) → **không** ghi W1 vào file này; W1 chỉ ở `config.toml` của HUMAN LEAD và CP7.

## Acceptance criteria

- AC1 khai thị: geometry mới hợp lệ (không PlanError) với 3 dòng title; test chốt hằng số mới + tên layout mới; hash khai thị đổi, hash / `render_key` Short không đổi bởi W2.
- AC2 Short với W1: `plan.geometry` hợp lệ (title 3 dòng không đè header).
- AC3 CP7 decision ghi sửa đổi (W1 / W2, ngày, nguồn).
- AC5 (W4) Short / khai thị render có intro 5 s (số frame verify khớp), test cập nhật.
- AC4 full suite PASS; render thật 1 Short + 1 khai thị, HUMAN LEAD xem PASS.

## Verification

Test render targeted; full suite `pytest -q -n auto`; render thật ngoài sandbox.

## Result

- Implementer: Codex (gpt-6.1-sol, high); ORCHESTRATOR sửa `config.toml` [render] theo W1 (backup `~/.local/share/auto-short/config.toml.bak-2026-12-02-rnd`).
- Commit `2083c82`; full suite `pytest -q -n auto` 4886 PASS (2026-12-02).
- Chạy thật trên 8080 (`test/combo-1202`): render lại 60 tập (TT 42–50, VLT 46–51, CƯT 46–50, ĐT 36–102; chỉ chạy lại bước render). TT 42: Short 10 phút, khai thị 7 phút.
- AC4 / AC5: HUMAN LEAD xem khung hình + intro 5 s, OK 2026-12-02.
- Status: READY.
