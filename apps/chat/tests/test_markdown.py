from html.parser import HTMLParser

import pytest

from chat import Settings, create_app, render_markdown
from tests.fixtures import FixtureModel
from tests.test_chat import client, events


class Elements(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.elements = []
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        self.elements.append((tag, dict(attrs)))


@pytest.mark.parametrize(
    "source",
    [
        '<script>alert(1)</script><img src=x onerror="alert(1)">',
        '<svg onload="alert(1)"><a xlink:href="javascript:alert(1)">x</a></svg>',
        "[x](javascript:alert%281%29)",
        "[x](JaVaScRiPt:alert%281%29)",
        "[x](jav&#x61;script:alert%281%29)",
        "[x](javascript&#58;alert%281%29)",
        "[x](java&#10;script:alert%281%29)",
        "[x](vbscript:msgbox%281%29)",
        "[x](data:text/html;base64,PHNjcmlwdD4=)",
        "[x](data:image/svg+xml,%3Csvg%20onload=alert%281%29%3E)",
        "![x](data:image/svg+xml,%3Csvg%20onload=alert%281%29%3E)",
        "![tracking](https://example.com/pixel.png)",
        '![x](https://example.com/x "onerror=alert(1)")',
        "[x](file:///etc/passwd)",
        "[x](//example.com/x)",
        '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
        '<a href="https://example.com" onclick="alert(1)">x</a>',
    ],
)
def test_untrusted_markdown_has_no_active_content(source):
    parsed = Elements(render_markdown(source))
    for tag, attrs in parsed.elements:
        assert tag in {"p", "a"}
        assert not any(key.startswith("on") for key in attrs)
        if "href" in attrs:
            assert attrs["href"].startswith(
                ("https://", "http://", "mailto:", "#", "/")
            )


def test_markdown_features_and_literal_fenced_code():
    html = render_markdown(
        "# Heading\n\n**bold** and *italic* and `inline`\n\n"
        "- one\n- two\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n"
        "[safe](https://example.com)\n\n"
        "```html\n<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n```"
    )
    tags = {tag for tag, _ in Elements(html).elements}
    assert {"h1", "strong", "em", "code", "ul", "li", "table", "a", "pre"} <= tags
    assert '<code class="language-html">&lt;script&gt;alert(1)&lt;/script&gt;' in html
    assert "&lt;img src=x onerror=alert(1)&gt;" in html
    assert "script" not in tags and "img" not in tags


async def test_stream_and_reload_share_rendered_markdown(mcp_url):
    async with client(
        create_app(settings=Settings(mcp_url=mcp_url), chat_model=FixtureModel())
    ) as c:
        initial = await c.get("/api/conversation")
        assert "atg_chat=" in initial.headers["set-cookie"]
        assert "gate_chat=" not in initial.headers["set-cookie"]
        records = events(await c.post("/api/chat", json={"text": "markdown"}))
        assistant = next(e for e in records if e["type"] == "assistant")
        restored = (await c.get("/api/conversation")).json()["events"]
        assert assistant == next(e for e in restored if e["type"] == "assistant")
        assert "<table>" in assistant["html"]
        assert "<img" not in assistant["html"]
        page = await c.get("/")
        assert "New chat" not in page.text
        assert "Your workspace" not in page.text
        assert "default-src 'self'" in page.headers["content-security-policy"]
