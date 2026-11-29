"""Deterministic model for tests and explicit browser verification only."""

import asyncio
from typing import Any

from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from pydantic import Field


class FixtureModel(BaseChatModel):
    tools: list[Any] = Field(default_factory=list)
    delay: float = 0

    @property
    def _llm_type(self):
        return "verification-fixture"

    def bind_tools(self, tools, **kwargs):
        assert tools, "Empty catalogs must not be bound"
        return self.model_copy(update={"tools": tools})

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        humans = [m for m in messages if isinstance(m, HumanMessage)]
        text = humans[-1].content.lower()
        last_user = max(
            i for i, m in enumerate(messages) if isinstance(m, HumanMessage)
        )
        turn = messages[last_user + 1 :]
        results = [m for m in turn if isinstance(m, ToolMessage)]
        needs_tool = text in {"add", "fail", "block", "multi"}
        if "remember" in text:
            reply = AIMessage(
                content=f"I remember {len(humans)} user turns. First message: {humans[0].content}"
            )
        elif text == "markdown":
            reply = AIMessage(
                content="## Markdown\n\nA **clear** reply with `inline code` and a "
                "[link](https://example.com).\n\n- First item\n- Second item\n\n"
                "| Field | Value |\n| --- | --- |\n| Status | Ready |\n\n"
                '```python\nprint("<safe>")\n```\n\n'
                "<img src=x onerror=alert(1)>\n\n"
                "[unsafe](javascript:alert%281%29)\n\n"
                "![no tracking](https://example.com/pixel.png)"
            )
        elif not needs_tool or not self.tools:
            reply = AIMessage(content="Hello! How can I help?")
        elif results and (text != "multi" or len(results) >= 2):
            reply = AIMessage(content="Tool returned. " + str(results[-1].content))
        else:
            if text == "block":
                tool = next(t for t in self.tools if t.name == "atg_invoke")
                args = {"tool": "missing-fixture-tool", "arguments": {}, "sessions": {}}
            else:
                tool = next(t for t in self.tools if "add" in t.name)
                args = {"a": 2 if not results else 5, "b": 3}
                schema = tool.args_schema
                if hasattr(schema, "model_json_schema"):
                    schema = schema.model_json_schema()
                if "intension" in schema.get("properties", {}):
                    args["intension"] = "Add two numbers for the chat smoke test."
                if text == "fail" and "fail" in schema.get("properties", {}):
                    args["fail"] = True
            reply = AIMessage(
                content="",
                tool_calls=[
                    {
                        "id": f"call-{len(humans)}-{len(results)}",
                        "name": tool.name,
                        "args": args,
                    }
                ],
            )
        return ChatResult(generations=[ChatGeneration(message=reply)])

    async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
        humans = [m for m in messages if isinstance(m, HumanMessage)]
        await asyncio.sleep(10 if humans[-1].content == "slow" else self.delay)
        return self._generate(messages, stop, run_manager, **kwargs)
