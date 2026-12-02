# Task: PUB3.3 — "Thiếu" chỉ tính mã đã xem

## Status / Approval

- Status: READY
- Type: FEATURE
- Change class: S1 — đổi định nghĩa "thiếu" của `check.compare` (trang Lịch YouTube, báo cáo `check`, chỗ giữ của `schedule`); không đổi schema file
- Owner: HUMAN LEAD
- Execution profile: dual-agent
- Orchestrator: claude-code — review, test, chạy `check` thật 4 kênh, so sánh trước / sau
- Implementer: codex
- Human Lead: HUMAN LEAD
- Authorization mode: task
- Authorization source: HUMAN LEAD 2026-12-02 "Từ nay tính mã đang thiếu chỉ tính tới video đã xem. Vì xem xong mới upload"
- Parallel group: —
- Owned paths: `src/auto_short/publish/check.py`, `tests/test_publish_check_watched.py` (mới), contract này
- Dependencies: PUB3.1 / PUB3.2 (`check.compare`, `schedule` giữ chỗ), CP8.21 D4 `watched.json` — đã merge
- Base commit / branch: `cb101df` / `feature/pub33-missing-watched`
- Human Lead approval: accepted 2026-12-02 ("Duyệt")
- Implementation authorized: YES

## Goal

HUMAN LEAD chỉ upload Short / khai thị sau khi đã xem (tick "Đã xem"). Vì vậy mã chưa xem mà chưa có trên kênh là bình thường, không phải "thiếu". Danh sách "Thiếu" (báo cáo `check`, trang Lịch YouTube) và chỗ giữ của `schedule` chỉ gồm mã **đã xem nhưng chưa có trên kênh**.

## Scope

- In scope: `check.inventory` / `check.compare` biết trạng thái "Đã xem" của từng mã Short / khai thị; quy tắc M1–M3.
- Out of scope: bản dọc (giữ quy tắc cũ); cách tick "Đã xem"; khung giờ, `--reflow`, bản trùng (PUB3.2 giữ nguyên); giao diện trang Lịch YouTube (chỉ hiển thị kết quả mới).

## Authority / key decisions

- **M1**: mã Short / khai thị là "thiếu" ⇔ có trên website, chưa có trên kênh, **và đã tick "Đã xem"** (`work/<id>/watched.json` hoặc `<id>.kt`; tick "đã xem bản cũ" cũng tính là đã xem). Bỏ điều kiện cũ "tập ≤ tập lớn nhất trên kênh" cho 2 loại này.
- **M2**: mã chưa xem, chưa có trên kênh → không thiếu, không giữ chỗ; đếm vào "chưa upload" (`pending`) như mã cuối dãy hiện nay.
- **M3**: `schedule` tự theo vì dùng chung `check.compare`: chỉ giữ chỗ cho mã thiếu theo M1.
- Đọc `watched.json` hỏng / thiếu file = chưa xem (không lỗi, như web).

## Implementation approach

Ánh xạ (loại, tập, clip) → clip_id theo đúng thứ tự mà `inventory` đang dùng (`khaithi_thumbs.titles`), đọc tick bằng `review.watched.read_watched` / `watched_status`. Tái dùng helper có sẵn, không viết parser mới.

## Acceptance criteria

- AC1 mã đã xem + chưa có trên kênh → "thiếu"; chưa xem → không thiếu (kể cả nằm giữa hai mã đã có).
- AC2 bản dọc: kết quả như trước.
- AC3 `schedule` không giữ chỗ cho mã chưa xem.
- AC4 test hiện có của check / schedule vẫn PASS; full suite PASS.
- AC5 chạy thật `check` 4 kênh: Tín Nguyện T36–T43 và Cảm Ứng Thiên T42–T43 (chưa xem) không còn trong "Thiếu"; báo cáo trước / sau cho HUMAN LEAD.

## Verification

`pytest -q tests/test_publish_check_watched.py tests/test_publish_schedule_gaps.py`; full suite `pytest -q -n auto`; `check` thật 4 kênh (ngoài sandbox).

## Result

- Codex (session 01a23675-84ef-72c0-a1bc-69ded090814e, effort high, 63,2 k tokens, 1 vòng). `check.py` +48 / −8, `tests/test_publish_check_watched.py` +134.
- Targeted 120 passed; full suite `pytest -q -n auto`: 4884 passed, 2 skipped (175 s).
- AC5 chạy thật 2026-12-02 (code nhánh): Tín Nguyện 89 → 0; Cảm Ứng Thiên 48 → 45 (T42_KT01, T42_S03, T42_S07 chưa xem → bỏ; T42–T43 còn lại đã xem nên vẫn thiếu); NDCL 35 → 35, VLT 20 → 20 (các mã thiếu đều đã tick xem).
