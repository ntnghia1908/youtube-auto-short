"""RND-wide-panels AC1/AC2: fit three title lines at the chosen reference sizes."""

from dataclasses import replace

import pytest

from auto_short.config import RenderConfig
from auto_short.render import plan
from auto_short.render.stage import fit_clip_title, font_path
from auto_short.render.text import Font


@pytest.mark.parametrize("khaithi, size, height", [(False, 92, 316), (True, 103, 351)])
def test_wide_panels_fit_three_title_lines(khaithi, size, height):
    cfg = replace(RenderConfig(), header_panel_width=0.94, header_panel_height=0.145,
                  header_font_size=0.06, title_panel_width=0.94, title_panel_height=0.17,
                  title_font_size=0.085, panel_padding_x=0.015, panel_padding_y=0.012)
    cfg = plan.render_config_for(cfg, khaithi)
    g = plan.geometry(cfg, khaithi=khaithi)
    title = "Tâm thiện thì tướng mạo cũng từ bi cuộc đời an vui"
    fit = fit_clip_title(Font(font_path(cfg)), title, cfg, g)
    assert len(fit.lines) == 3 and " ".join(fit.lines) == title
    assert fit.font_size == size and fit.panel_height == height
    lay = plan.layout(g, fit.panel_height, 1440, 1080)
    assert lay.header.w == lay.title.w == 1015
    assert lay.title.y >= lay.header.y + lay.header.h
    assert lay.header.y >= g.min_frame_margin
    assert lay.title.y + lay.title.h <= plan.HEIGHT - g.min_frame_margin
    if khaithi:
        assert lay.title.y == lay.video.y + lay.video.h + 11
        assert lay.header.y + lay.title.y + lay.title.h == plan.HEIGHT
    else:
        assert g.title_max_h == 316
        assert lay.title.y + lay.title.h == 1600
