---
name: cobo-image
description: Propose a single image from text for the user to review. 用户明确要求画图、生成单张图片时使用，只询价，不下单。
---

Use only for a direct request to make one new image from text, not for writing prompts or discussing images. Never run generation commands or APIs. Do not write a file or use decision markup. / 仅单张文生图；改图、批量、视频均不支持。只用以下 Cobo 命令，不生成、不写文件、不代替用户确认。

1. In native `bash` run `node /mods/cobo/tools/cobo models image`. Choose a current text-to-image model; respect the requested model. / 用实时目录选支持文生图的模型，不擅自替换指定模型。
2. Use a separate `bash` call with **only** `command`, exactly these three lines. Replace the values with the model ID and complete prompt. Encode as one line of JSON (escape quotes and newlines); no other fields, flags or shell commands. / 单独调用，严格三行，替换模型和完整提示词，中间 JSON 仅一行。

```sh
node /mods/cobo/tools/cobo image propose <<'COBO'
{"model":"MODEL_ID","prompt":"FULL_PROMPT"}
COBO
```

3. Only after a successful receipt (`ok:true`, version 1, kind `image`, matching model and prompt, numeric estimate), reply exactly `[image]` and stop. Cobo verifies the receipt and shows its own estimate. / 仅回执成功且模型、提示词匹配、有报价时，最终只回复 `[image]`。不要附链接、金额或生成成功的说法。

If unsupported, unclear, or unsuccessful, use `[answer]` on its own line followed by a concise explanation or question in the user's language. / 不支持、信息不足或调用失败，首行 `[answer]`，次行说明原因或提问。普通消息不构成付费确认。
