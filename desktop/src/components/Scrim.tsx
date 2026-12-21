// SPDX-License-Identifier: AGPL-3.0-or-later

import { forwardRef, type HTMLAttributes } from "react";
import { createPortal } from "react-dom";

/** 对话框的遮罩层（.scrim），一律渲染到 <body> 下。
 *
 *  对话框原先就地渲染在各自页面里，也就是 .main 内部。.main 一旦形成层叠上下文、
 *  被 View Transitions 截取，或成为 fixed 元素的包含块（WebKit 对 view-transition-name
 *  的处理），对话框就会被裁在主区里、被侧栏盖住（0.10.4：新建代理、导入订阅弹窗左侧被侧栏挡住）。
 *  挂到 <body> 下，弹窗只和其他顶层浮层比 z-index，不再受所在页面的样式影响。
 *
 *  React 的事件仍按组件树冒泡，所以 onMouseDown 关闭、键盘处理等行为与原来一致。 */
export const Scrim = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(function Scrim(props, ref) {
  return createPortal(<div ref={ref} {...props} />, document.body);
});
