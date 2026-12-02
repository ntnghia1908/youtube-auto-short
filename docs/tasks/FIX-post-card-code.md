# Task: FIX-post-card-code — Thẻ bài đăng hiện mã tập + S/KT; bài đã đăng không ghi "Chưa có lịch video"

## Status / Approval

- Status: READY
- Type: FIX
- Change class: S1 — giao diện trang Bài đăng + dòng nguồn trong nội dung bài sao chép; không đổi API / schema
- Owner: HUMAN LEAD
- Execution profile: dual-agent
- Orchestrator: claude-code — review, test, ghim 8080 vào commit nhánh, HUMAN LEAD thử trên điện thoại
- Implementer: codex
- Human Lead: HUMAN LEAD
- Authorization mode: task
- Authorization source: HUMAN LEAD 2026-12-02 "Trong mỗi bài đăng chưa đăng thêm thông tin tập và s hoặc kt mấy luôn"; nhãn "Chưa có lịch video" sai trên bài đã tick đăng (VLT T33_S01–S03)
- Parallel group: —
- Owned paths: `src/auto_short/web/static/app.js`, `src/auto_short/post/logic.py` và nơi gọi `compose_copy_text` / `text_parts` (truyền mã bài), test liên quan (bổ sung), contract này
- Dependencies: PST1 / PST2 (đã merge)
- Base commit / branch: `cb101df` / `fix/post-card-code`
- Human Lead approval: accepted 2026-12-02 ("Duyêt nhưng thêm thông tin ở dòng cuối của bài đăng để tôi dể dò vd tập 22 -KT01"; chọn: trong nội dung bài)
- Implementation authorized: YES

## Goal

- **C1**: thẻ bài **chưa đăng** hiện rõ mã bài ở đầu thẻ, dạng `T33 · S04` / `T33 · KT01` (từ `post.code` API đã trả), thay cho mã nội bộ `k04` khó hiểu. Thẻ chưa có bài (chưa soạn) hoặc không có `code`: giữ như cũ.
- **C2**: bài **đã tick "Đã đăng"** mà không có giờ → nhãn giờ ghi "Đã đăng" (không ghi "Chưa có lịch video"); tiêu đề nhóm / sắp xếp không đổi.

- **C3** (Amendment A, HUMAN LEAD 2026-12-02): dòng nguồn trong **nội dung bài** (văn bản sao chép và bản `.docx`, dùng chung `text_parts`) nối thêm mã clip khi bài có `code` hợp lệ: `— HT. Tịnh Không, [HD] Kinh Vô Lượng Thọ tập 33 - S04` / `… tập 22 - KT01`. Không có `code` → dòng như cũ. Áp lúc đọc (bài đã soạn cũng có), không ghi lại file bài.

## Scope

- Out of scope: cách xếp giờ, mốc, API, thẻ bài đã đăng có giờ (giữ nguyên).

## Acceptance criteria

- AC1 bài chưa đăng có `code` `T33_S04` → đầu thẻ hiện `T33 · S04`; `T33_KT01` → `T33 · KT01`.
- AC2 bài đã đăng, `slot_at` rỗng → nhãn "Đã đăng".
- AC4 (C3) văn bản sao chép + `.docx` của bài `T33_S04` có `tập 33 - S04`; bài không có code giữ nguyên dòng cũ.
- AC3 test web liên quan + full suite PASS; HUMAN LEAD xem trang VLT T33 trên điện thoại PASS.

## Verification

Test targeted trang Bài đăng; full suite `pytest -q -n auto`; 8080 ghim commit nhánh để thử thật.

## Result

- Implementer: Codex; commit `f2dfa64` (+ Amendment A: mã clip ở dòng nguồn, vd "… tập 33 - S04").
- Full suite `pytest -q -n auto` 4886 PASS (2026-12-02).
- 8080 ghim commit nhánh (sau đó `test/combo-1202`); HUMAN LEAD thử trên điện thoại PASS 2026-12-02.
- Status: READY.
