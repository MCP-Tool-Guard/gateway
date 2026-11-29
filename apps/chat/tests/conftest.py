import pytest
from mcp.server.fastmcp import FastMCP
from mcp.types import CallToolResult, TextContent

from tests.test_chat import serve


@pytest.fixture
def mcp_url():
    mcp = FastMCP("test", stateless_http=True)

    @mcp.tool()
    def add(a: int, b: int, intension: str, fail: bool = False) -> CallToolResult:
        if fail:
            return CallToolResult(
                isError=True,
                content=[TextContent(type="text", text="Result withheld")],
                structuredContent={
                    "outcome": "executed_result_withheld",
                    "reasons": ["fixture denial"],
                },
            )
        return CallToolResult(
            content=[TextContent(type="text", text=str(a + b))],
            structuredContent={"sum": a + b, "intension": intension},
        )

    with serve(mcp.streamable_http_app()) as url:
        yield url + "/mcp"
