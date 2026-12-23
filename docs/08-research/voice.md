# 共享麦克风的待验证问题

语音暂缓。真人与 AI 的同桌体验先用文字测，后续也可让真人保留语音习惯、AI 输出文字。第一份有使用权限的真实录屏可以同时帮助判断发言节奏和声纹实际表现。

飞书 Rooms 的公开资料描述了会中字幕标注说话人，官方 CLI 展示了会中事件里的说话人字段。还需在目标会议室验证共用麦克风识别到的人是否以稳定个人标识写入接口。普通个人设备、Rooms 专业版和会后妙记的边界不同。[飞书声纹说明](https://www.feishu.cn/hc/zh-CN/articles/679093019875) · [会中事件接口](https://github.com/larksuite/cli/blob/main/skills/lark-meeting/references/lark-vc-meeting-events.md)

火山引擎公开了流式识别的说话人分离和预注册声纹匹配。会议规模、多人重叠、未知发言人和实际延迟需在同一录音条件下测。个人设备可依据已绑定的音轨归属，公共麦克风可提供手机主动标记和无声纹回退。[官方说明](https://docs.volcengine.com/docs/doubao-voice/llm-asr-speaker-separation-best-practice?lang=zh)

复测时对齐原音、现场字幕和服务端归属。分别记录漏识别、误归因、纠正时机和公私聊路由。声纹注册由参与者选择，保留退出方式。低置信度发言作为未知来源，允许纠正，不能改写成可信身份。
