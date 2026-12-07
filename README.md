# 轻琴 PianoLite

面向零基础用户的极简、平板优先（Tablet-First）跨端 Web / PWA 钢琴与简谱跟弹工具。

- 在线体验：https://piano.cjt0503.top

## 核心特性

- **平板与手机横屏零滚动**：固定整屏 15 个白键（2 个八度），按所选曲目音域自动定窗，弹奏全程无需左右滑动；手机横屏自动切换单行顺滑横向简谱卷轴。
- **双模式弹奏与双简谱样式**：
  - **跟弹模式（Wait-for-Note）**：琴键亮蓝灯提示当前音，按对自动推进，点击乐谱任意音符可快速跳转。
  - **自由模式**：完整看谱自由弹奏。
  - **示范播放**：基于 Web Audio `AudioContext.currentTime` 硬件时钟前瞻调度，零漂移支持 `0.5× / 0.75× / 1× / 1.25×` 调速。
  - **乐谱样式可切换**：默认「极简」排布，可在设置中一键切换「时间格」按真实拍长与停顿比例显示。
- **本地真钢琴采样，离线秒开**：内置 13 个精选开源 Salamander Grand Piano 三角钢琴采样与 PWA 离线缓存（总计约 1.1 MB），无境外音源 CDN 依赖，iPad/iPhone Safari 可“添加到主屏幕”全屏离线使用。
- **双轨钢琴伴奏与 `.mid` 导入**：
  - 内置 16 首精选曲目（13 首真实双轨 `.mid` + 3 首入门经典），支持「精简 / 完整」版本切换与自动左手钢琴伴奏（可随时开关）。
  - 支持直接拖拽/上传标准 `.mid` 文件（自动分离右手主旋律与左手原版伴奏，支持智能减黑键移调或保持原调）及纯文本简谱，全部保存在浏览器本地（`localStorage`）。
- **多指触控 & 电脑键盘直觉映射**：
  - 基于原生 `Pointer Events` 状态机支持平板多指和弦、滑奏与零粘键释放。
  - 电脑键盘：低音 `Z–M`｜中音 `A–J`｜高音 `Q–U`｜按住 `Shift` 触发升半音黑键｜`Space` 播放/停止示范。

## 本地开发与构建

```bash
npm install
npm run dev      # 本地开发预览（支持局域网平板访问）
npm test         # 运行 Vitest 单元测试
npm run build    # TypeScript 类型检查 + 生产构建（输出到 dist/）
```

## 开源音源致谢

钢琴采样精选自开源 [Salamander Grand Piano](https://archive.org/details/SalamanderGrandPianoV3)（Alexander Holm, CC-BY 3.0）。
