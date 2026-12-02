"""PUB3.3: watched-only Short / KT holes shared by check and schedule."""
from copy import deepcopy

import pytest

from auto_short.packaging import khaithi_thumbs
from auto_short.publish import check, schedule
from auto_short.render.full import vertical_path
from auto_short.review.logic import empty_review
from auto_short.review.watched import WATCHED_NAME, empty_watched
from auto_short.workspace import atomic_write_json, read_json_dict
from test_publish_kt import IDS, PID, workspace  # noqa: F401
from test_publish_schedule import NOW, video


@pytest.fixture
def watched_workspace(workspace):
    cfg = workspace
    for base in IDS:
        for owner in (base, base + ".kt"):
            folder = cfg.workspace.dir / owner
            doc = read_json_dict(folder / "titles.json")
            doc["titles"] = [dict(clip_id=cid, candidate_id=candidate, title=title,
                                  status="titled" if title else "untitled")
                             for cid, candidate, title in (
                                 ("k07", "c01", "Tựa đầu"), ("k02", "c02", "Đã xóa"),
                                 ("k09", "c03", None), ("k04", "c04", "Tựa sau"))]
            atomic_write_json(folder / "titles.json", doc)
            review = empty_review(owner)
            review["rejected"] = [dict(clip_id="k02", candidate_id="c02")]
            review["added"] = [dict(clip_id="m02", candidate_id="manual", start=0, end=60,
                                    source="transcript", title="Thêm tay", ai_title=None, alternatives=[])]
            atomic_write_json(folder / "review.json", review)
            shorts = [dict(clip_id=cid, candidate_id=candidate, status="rendered", sha256="a" * 64)
                      for cid, candidate in (("k07", "c01"), ("k02", "c02"), ("k09", "c03"),
                                             ("k04", "c04"), ("m02", "manual"))]
            for short, reason in zip(shorts[1:3], ("rejected", "untitled")):
                short.update(status="skipped", sha256=None, skip_reason=reason)
            atomic_write_json(cfg.render.output_dir / owner / "render_manifest.json",
                              dict(episode_id=owner, shorts=shorts))
            # T7's second visible title is stale-watched; T11's added title is watched.
            cid, candidate = ("k04", "c04") if base == IDS[1] else ("m02", "manual")
            watched = empty_watched(owner)
            watched["watched"] = [dict(clip_id=c, candidate_id=k, sha256="b" * 64,
                                       at="2026-11-17T00:00:00Z")
                                  for c, k in ((cid, candidate), ("k02", "c02"),
                                               ("k07", "old-candidate"), ("k99", "removed"))]
            atomic_write_json(folder / WATCHED_NAME, watched)
    return cfg


@pytest.mark.parametrize("kind,prefix", [("short", "S"), ("kt", "KT")])
def test_watched_holes_join_visible_title_ids_and_ignore_channel_maximum(watched_workspace, kind, prefix):
    cfg = watched_workspace
    owner = IDS[1] + (".kt" if kind == "kt" else "")
    assert [t.clip_id for t in khaithi_thumbs.titles(cfg, owner, short=kind == "short")] == [
        "k07", "k04", "m02"]
    stock = check.inventory(cfg, PID)
    assert stock == {(k, n, c) for k in ("short", "kt") for n in (7, 11) for c in (1, 2, 3)}
    sources = [video("first", f"T7_{prefix}01_a.mp4"), video("last", f"T7_{prefix}03_a.mp4")]
    before = deepcopy((sources, stock))
    result = check.compare(sources, stock)
    assert {r["key"] for r in result["rows"] if r["group"] == "missing" and r["kind"] == kind} == {
        f"T7_{prefix}02", f"T11_{prefix}03"}
    assert result["summary"][kind] == dict(website=6, channel=2, duplicates=0, missing=2,
                                          unexpected=0, pending=2, pending_episodes=[11])
    # The other kind has no channel videos: ticks still create holes, and an old
    # candidate's tick on visible clip 1 does not mark the current candidate watched.
    other = "kt" if kind == "short" else "short"
    assert result["summary"][other]["missing"] == 2
    assert result["summary"][other]["pending"] == 4
    assert result["summary"][other]["pending_episodes"] == [7, 11]
    assert (sources, stock) == before
    assert {tuple(k): k.watched for k in stock} == {tuple(k): k.watched for k in before[1]}


@pytest.mark.parametrize("kind,prefix", [("short", "S"), ("kt", "KT")])
@pytest.mark.parametrize("broken", ["missing", "json", "schema", "episode", "entry"])
def test_missing_or_broken_watched_is_pending_even_between_uploads(watched_workspace, kind, prefix, broken):
    cfg = watched_workspace
    for base in IDS:
        owner = base + (".kt" if kind == "kt" else "")
        path = cfg.workspace.dir / owner / WATCHED_NAME
        if broken == "missing":
            path.unlink()
        elif broken == "json":
            path.write_text("{broken", encoding="utf-8")
        else:
            doc = read_json_dict(path)
            if broken == "schema":
                doc["schema_version"] = 99
            elif broken == "episode":
                doc["episode_id"] = "another-episode"
            else:
                doc["watched"][0]["sha256"] = "invalid"
            atomic_write_json(path, doc)
    sources = [video("first", f"T7_{prefix}01_a.mp4"), video("last", f"T11_{prefix}03_a.mp4")]
    result = check.compare(sources, check.inventory(cfg, PID))
    assert not [r for r in result["rows"] if r["kind"] == kind and r["group"] == "missing"]
    assert result["summary"][kind]["pending"] == 4
    assert result["summary"][kind]["pending_episodes"] == [7, 11]
    other = "kt" if kind == "short" else "short"
    assert result["summary"][other]["missing"] == 2  # owner files are independent


def test_vertical_holes_keep_episode_cutoff(watched_workspace):
    cfg = watched_workspace
    for base in IDS:
        path = vertical_path(cfg, base)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"vertical")
    stock = check.inventory(cfg, PID)
    for sources, holes, pending in (([], set(), [7, 11]),
                                    ([video("later", "Bộ kinh_Tập9_Doc.mp4")], {"T7"}, [11]),
                                    ([video("last", "Bộ kinh_Tập11_Doc.mp4")], {"T7"}, [])):
        result = check.compare(sources, stock)
        assert {r["key"] for r in result["rows"] if r["kind"] == "vertical" and r["group"] == "missing"} == holes
        assert result["summary"]["vertical"]["pending_episodes"] == pending
        assert result["summary"]["vertical"]["pending"] == len(pending)


@pytest.mark.parametrize("kind,prefix", [("short", "S"), ("kt", "KT")])
@pytest.mark.parametrize("reflow", [False, True])
def test_schedule_reserves_only_watched_codes(watched_workspace, kind, prefix, reflow):
    stock = check.inventory(watched_workspace, PID)
    sources = [video("first", f"T7_{prefix}01_a.mp4"), video("last", f"T11_{prefix}03_a.mp4")]
    before = deepcopy((sources, stock))
    rows = schedule.plan(sources, NOW, stock, reflow=reflow)
    assert [r["key"] for r in rows if r["status"] == "giữ chỗ"] == [f"T7_{prefix}02"]
    assert [r["key"] for r in rows if r["publish_at"]] == [
        f"T7_{prefix}01", f"T7_{prefix}02", f"T11_{prefix}03"]
    without_ticks = schedule.plan(sources, NOW, set(tuple(k) for k in stock))
    assert len([r for r in without_ticks if r["status"] == "giữ chỗ"]) == 4  # legacy caller
    assert (sources, stock) == before
