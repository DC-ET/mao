// @vitest-environment jsdom
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import ElementPlus from 'element-plus'
import { afterEach, describe, expect, it } from 'vitest'
import GitCloneUrlField from './GitCloneUrlField.vue'

function mountField(initial = '') {
  const value = ref(initial)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({
    setup() {
      return () => h(GitCloneUrlField, {
        modelValue: value.value,
        'onUpdate:modelValue': (next: string) => { value.value = next },
      })
    },
  }))
  app.use(ElementPlus)
  app.mount(host)
  return {
    host,
    value,
    async type(text: string) {
      const input = host.querySelector('input')
      if (!input) throw new Error('input missing')
      input.value = text
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
    },
    unmount() {
      app.unmount()
      host.remove()
    },
  }
}

describe('GitCloneUrlField', () => {
  const mounted: Array<{ unmount: () => void }> = []
  afterEach(() => {
    mounted.splice(0).forEach((item) => item.unmount())
  })

  it('粘贴 SSH 地址后改写成 HTTPS，并说明要用 Git 凭证', async () => {
    const field = mountField()
    mounted.push(field)
    await field.type('git@gitee.com:yangjiayi/agent-workbench-mimo.git')
    expect(field.value.value).toBe('https://gitee.com/yangjiayi/agent-workbench-mimo.git')
    expect(field.host.textContent).toContain('已将 SSH 地址转为 HTTPS')
    expect(field.host.textContent).toContain('Git 凭证')
  })

  it('带非默认端口的 SSH 地址留在输入框里，并写出原因', async () => {
    const field = mountField()
    mounted.push(field)
    await field.type('ssh://git@git.example.com:2222/org/repo.git')
    expect(field.value.value).toBe('ssh://git@git.example.com:2222/org/repo.git')
    expect(field.host.textContent).toContain('非默认端口')
  })

  it('逐字输入还没写完的 SSH 地址时不改写，并提示改用 HTTPS', async () => {
    const field = mountField()
    mounted.push(field)
    await field.type('git@')
    expect(field.value.value).toBe('git@')
    expect(field.host.textContent).toContain('不支持 SSH')
  })
})