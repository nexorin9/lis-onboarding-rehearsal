/**
 * 浏览器入口 — Task 12 收敛版。
 *
 * 职责：找到 #root，注入 globals.css（设计 tokens + 基础原子 + 布局壳），
 * 然后用 React 18 createRoot 挂载 <App />。
 *
 * 不在此处放路由 / 全局 Provider；后续 task 再按需注入。
 */

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { App } from './App.js'
import './styles/globals.css'

const rootEl = document.getElementById('root')
if (!rootEl) {
  throw new Error('[main] #root element missing in index.html')
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>
)
