"""FIX-post-card-code: source text and actual docx export without HTTP/socket."""
from contextlib import nullcontext

import pytest
from docx import Document

from auto_short.post import export, logic
from auto_short.web.context import WebContext
from test_web_cp831 import VID, KT, SERIES, add_posts, make_episode, tcfg


@pytest.mark.parametrize("code,suffix", [
    (None, ""), ("", ""), ("bad", ""), ("T33_S00", ""), ("T33_S4", ""),
    ("T33_S04_title.mp4", ""), ("T33_S04", " - S04"), ("T33_KT01", " - KT01"),
    ("T33_S104", " - S104"),
])
def test_source_code_is_optional_and_shared(code, suffix):
    fields = {"speaker": "HT.Tịnh Không", "series": "[HD] Kinh Vô Lượng Thọ", "episode": "33"}
    expected = "— HT. Tịnh Không, [HD] Kinh Vô Lượng Thọ tập 33" + suffix
    head, paras, source = logic.text_parts(title="Tựa", paragraphs=[" Nội dung. "], header_fields=fields, code=code)
    assert source == expected
    assert logic.compose_copy_text(title="Tựa", paragraphs=[" Nội dung. "], header_fields=fields,
                                   code=code, link=None, hashtags=[]) == "\n\n".join([head, *paras, source])
    assert logic.header_line(None, code) is None


@pytest.mark.parametrize("kt", [False, True])
def test_context_docx_matches_copy_without_rewriting_posts(tcfg, tmp_path, kt):
    make_episode(tcfg, VID, "33", clips=("k03", "k04", "k07", "k09"), kt=True)
    eid, cid, code = (KT, "k01", "KT01") if kt else (VID, "k09", "S04")
    add_posts(tcfg, eid, [(cid, ["Nội dung."], None, False)])
    path = tcfg.workspace.dir / eid / "posts.json"
    before = path.read_bytes()
    ctx = WebContext.__new__(WebContext)
    ctx.config, ctx.post_lock = tcfg, nullcontext()
    items = ctx.export_items(eid)
    assert len(items) == 1
    item = items[0]
    assert item["source"] == f"— HT. Tịnh Không, {SERIES} tập 33 - {code}"
    from auto_short.post import store
    entry = store.read_posts(path, eid)["posts"][0]
    view = ctx.post_entry_view(entry, ep_src=None, title=item["head"], header_fields=ctx.post_header_fields(eid),
                               hashtags_list=[], code=f"T33_{code}")
    assert item["source"] in view["text"]
    output = tmp_path / "post.docx"
    export.build_docx(output, "Bài đăng", [export.ExportEpisode("Tập 33", [
        export.ExportGroup("Bài", [export.ExportPost(item["head"], item["paras"], item["source"])])])],
        tcfg.post.image_dir)
    assert item["source"] in [p.text for p in Document(output).paragraphs]
    assert path.read_bytes() == before


@pytest.mark.parametrize("kt", [False, True])
def test_route_callers_copy_edit_and_kept_snapshot_match_docx(tcfg, kt):
    """Call real route functions directly; no TestClient, lifespan or socket."""
    from types import SimpleNamespace

    from auto_short.post import kept
    from auto_short.web.routes import episode_edit, episodes

    make_episode(tcfg, VID, "33", clips=("k03", "k04", "k07", "k09"), kt=True)
    eid, cid, code = (KT, "k01", "T33_KT01") if kt else (VID, "k09", "T33_S04")
    add_posts(tcfg, eid, [(cid, ["Nội dung."], None, False)])
    ctx = WebContext.__new__(WebContext)
    ctx.config, ctx.post_lock, ctx.submit_lock = tcfg, nullcontext(), nullcontext()
    ctx.episode_or_404 = ctx.check_clip = lambda *a, **kw: None
    ctx.post_now = lambda: "2026-12-02T00:00:00Z"
    ctx.post_links = SimpleNamespace(times_path=tcfg.workspace.dir / "times.json",
                                    schedule_view=lambda *a, **kw: ({}, None, None, None))
    ctx.playlists = SimpleNamespace(hashtags_for=lambda eid: [], invalidate=lambda eid: None)
    ctx.runner = SimpleNamespace(drop_parked=lambda eid: None, latest=lambda eid: None,
                                 latest_post=lambda eid: None, latest_enhance=lambda eid: None,
                                 jobs=lambda: [], forget=lambda eid: None)
    ctx.restore_job = lambda eid: None
    ctx.compilations = SimpleNamespace(keep_favorites=lambda eid: lambda: None)
    ctx.storage = SimpleNamespace(invalidate=lambda: None)
    handlers = {r.name: r.endpoint for r in episode_edit.build(ctx).routes}
    before = ctx.posts_path(eid).read_bytes()
    post = handlers["api_posts"](eid)["posts"][0]
    assert post["code"] == code
    source = ctx.export_items(eid)[0]["source"]
    assert source.endswith(" - " + code.split("_")[1])
    assert source in post["text"] and post["chars"] == len(post["text"])
    assert ctx.posts_path(eid).read_bytes() == before
    edited = handlers["api_posts_edit"](eid, cid, episode_edit.PostEditIn(link=None))
    assert source in edited["text"] and edited["chars"] == len(edited["text"])
    view = ctx.export_items(eid, views=True)[0]
    assert view["code"] == code and view["source"] == source and source in view["copy_text"]
    delete = next(r.endpoint for r in episodes.build(ctx).routes if r.name == "api_episode_delete")
    assert delete(eid) == {"deleted": eid}
    assert kept.read(tcfg, eid)["posts"][0]["copy_text"] == edited["text"]
