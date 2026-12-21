#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""生成 .github/workflows/core-build-platform.yml（单个平台的分段接力编译）。

GitHub Actions 的 job 不能循环，接力只能写成 stage1 → stage2 → … 一串静态 job，
每段内容几乎一样，手写十几段容易抄错，所以由这个脚本生成。改段数或段内步骤时
改这里，然后重新运行：

  python3 tools/ci/gen-core-workflow.py > .github/workflows/core-build-platform.yml
"""

STAGES = 12

HEADER = """\
# 此文件由 tools/ci/gen-core-workflow.py 生成，不要手改。
#
# 单个平台的内核分段接力编译，由 core-build.yml 按平台矩阵调用。
#
# 每段 job：恢复上一段的源码树（第一段则下载源码包、补工具链、打补丁、gn gen）
# → ninja 编到本段截止时间 → 没编完就把整棵源码树打包成 artifact 交给下一段，
# 编完了就只收集签名打包需要的产物。段数上限 {stages}，单段约 {budget_hint} 分钟编译。

name: core build (one platform)

on:
  workflow_call:
    inputs:
      target:
        description: "macos-arm64 | macos-x64 | windows-x64"
        type: string
        required: true
      runner:
        type: string
        required: true
      chromium_version:
        type: string
        required: true
      tarball_flavor:
        description: "lite 或 full"
        type: string
        default: lite
      budget_minutes:
        description: "每段从 job 开始算起、允许 ninja 运行到的分钟数（其余时间留给打包上传）"
        type: number
        default: 290
      sccache:
        type: boolean
        default: false
      extra_gn_args:
        type: string
        default: ""
      ninja_jobs:
        type: string
        default: ""
      resume_run_id:
        description: "从这次 core build 运行留下的接力状态（core-state-<target>）续编；留空从源码包开始"
        type: string
        default: ""
    outputs:
      finished:
        description: "是否编完（true 时 core-product-<target> artifact 可用）"
        value: ${{{{ jobs.result.outputs.finished }}}}

permissions:
  contents: read
  actions: write

env:
  # 不能叫 TARGET：Chromium 的 run_bindgen.py 见到环境变量 TARGET 会直接报错退出
  XIUM_TARGET: ${{{{ inputs.target }}}}
  XIUM_TARBALL_FLAVOR: ${{{{ inputs.tarball_flavor }}}}
  XIUM_EXTRA_GN_ARGS: ${{{{ inputs.extra_gn_args }}}}
  XIUM_NINJA_JOBS: ${{{{ inputs.ninja_jobs }}}}
  # core-relay.sh 在 Windows 上用 gh 查 winget-pkgs 里 Windows SDK 安装包的地址
  GH_TOKEN: ${{{{ github.token }}}}

jobs:
"""

STAGE = """\
  stage{n}:
    name: stage {n}
{needs}{cond}    runs-on: ${{{{ inputs.runner }}}}
    timeout-minutes: 355
    outputs:
      finished: ${{{{ steps.build.outputs.finished }}}}
    defaults:
      run:
        shell: bash
    steps:
      - name: 记录本段开始时间
        run: |
          start="$(date +%s)"
          # 接力状态放在 runner 临时目录（与工作区同一块盘）；job 级 env 用不了 runner 上下文，只能在这里设
          {{
            echo "JOB_START=${{start}}"
            echo "DEADLINE=$((start + ${{{{ inputs.budget_minutes }}}} * 60))"
            echo "STATE_DIR=${{RUNNER_TEMP}}/relay-state"
          }} >> "${{GITHUB_ENV}}"

      - uses: actions/checkout@v4

      - name: 腾出磁盘
        run: tools/ci/free-disk.sh

      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"

      - name: 打包工具
        run: tools/ci/relay-tools.sh

      - name: sccache
        if: inputs.sccache
        uses: mozilla-actions/sccache-action@v0.0.9

      - name: sccache 环境
        if: inputs.sccache
        run: |
          {{
            echo "SCCACHE_GHA_ENABLED=true"
            echo "XIUM_CC_WRAPPER=sccache"
          }} >> "${{GITHUB_ENV}}"

{restore}
      - name: 编译到本段截止时间
        id: build
        run: tools/ci/core-relay.sh build "${{XIUM_TARGET}}" "${{DEADLINE}}"

      - name: 打包源码树给下一段
        if: steps.build.outputs.finished == 'false'
        run: |
          tools/ci/core-relay.sh pack "${{XIUM_TARGET}}" "${{STATE_DIR}}"
          df -h .

      - name: 上传接力状态
        if: steps.build.outputs.finished == 'false'
        uses: actions/upload-artifact@v4
        with:
          name: core-state-${{{{ inputs.target }}}}
          path: ${{{{ env.STATE_DIR }}}}/state.tar.zst.*
          compression-level: 0
          retention-days: 3
          overwrite: true
          if-no-files-found: error

      - name: 收集产物
        if: steps.build.outputs.finished == 'true'
        run: tools/ci/core-relay.sh product "${{XIUM_TARGET}}" "${{RUNNER_TEMP}}/product"

      - name: 上传产物
        if: steps.build.outputs.finished == 'true'
        uses: actions/upload-artifact@v4
        with:
          name: core-product-${{{{ inputs.target }}}}
          path: ${{{{ runner.temp }}}}/product
          retention-days: 7
          overwrite: true
          if-no-files-found: error

      # 编完了但收集或上传产物失败（打包脚本问题）：把编好的源码树存成接力状态，
      # 修好脚本后用 resume_run_id 续编，ninja 无事可做，直接进入收集产物，不必重编
      - name: 收尾失败时保存编好的源码树
        id: save_on_failure
        if: failure() && steps.build.outputs.finished == 'true'
        run: |
          rm -rf "${{RUNNER_TEMP}}/product"
          tools/ci/core-relay.sh pack "${{XIUM_TARGET}}" "${{STATE_DIR}}"

      - name: 上传编好的源码树
        if: failure() && steps.save_on_failure.outcome == 'success'
        uses: actions/upload-artifact@v4
        with:
          name: core-state-${{{{ inputs.target }}}}
          path: ${{{{ env.STATE_DIR }}}}/state.tar.zst.*
          compression-level: 0
          retention-days: 3
          overwrite: true
          if-no-files-found: error

"""

PREPARE = """\
      - name: 下载源码包、补工具链、打补丁、gn gen
        if: inputs.resume_run_id == ''
        run: tools/ci/core-relay.sh prepare "${XIUM_TARGET}" "${{ inputs.chromium_version }}"

      # 续编：取指定运行留下的接力状态。状态里是已打过补丁的源码树和 out 目录，
      # 只适合修打包 / 签名脚本后重跑；补丁或 gn 参数改了要从源码包重新开始。
      - name: 续编：下载指定运行的接力状态
        if: inputs.resume_run_id != ''
        uses: actions/download-artifact@v4
        with:
          name: core-state-${{ inputs.target }}
          path: ${{ env.STATE_DIR }}
          run-id: ${{ inputs.resume_run_id }}
          github-token: ${{ github.token }}

      - name: 续编：解包源码树
        if: inputs.resume_run_id != ''
        run: |
          tools/ci/core-relay.sh unpack "${XIUM_TARGET}" "${STATE_DIR}"
          df -h .
"""

RESTORE = """\
      - name: 下载上一段的状态
        uses: actions/download-artifact@v4
        with:
          name: core-state-${{ inputs.target }}
          path: ${{ env.STATE_DIR }}

      - name: 解包上一段的源码树
        run: |
          tools/ci/core-relay.sh unpack "${XIUM_TARGET}" "${STATE_DIR}"
          df -h .
"""

RESULT = """\
  result:
    name: result
    needs: [{needs}]
    if: always()
    runs-on: ubuntu-latest
    outputs:
      finished: ${{{{ steps.check.outputs.finished }}}}
    steps:
      - name: 汇总
        id: check
        env:
          RESULTS: ${{{{ toJSON(needs) }}}}
        run: |
          finished="$(jq -r '[.[] | select(.outputs.finished == "true")] | length' <<< "${{RESULTS}}")"
          failed="$(jq -r '[.[] | select(.result == "failure" or .result == "cancelled")] | length' <<< "${{RESULTS}}")"
          stages="$(jq -r '[.[] | select(.result != "skipped")] | length' <<< "${{RESULTS}}")"
          echo "### 内核 ${{{{ inputs.target }}}}：用了 ${{stages}} 段" >> "${{GITHUB_STEP_SUMMARY}}"
          if [ "${{finished}}" -gt 0 ]; then
            echo "finished=true" >> "${{GITHUB_OUTPUT}}"
            echo "已编完，产物 artifact：core-product-${{{{ inputs.target }}}}" >> "${{GITHUB_STEP_SUMMARY}}"
          else
            echo "finished=false" >> "${{GITHUB_OUTPUT}}"
            if [ "${{failed}}" -gt 0 ]; then
              echo "有一段失败或被取消，没有编完" >> "${{GITHUB_STEP_SUMMARY}}"
            else
              echo "{stages} 段用完仍未编完：调大 budget_minutes 或在 gen-core-workflow.py 里加段数" >> "${{GITHUB_STEP_SUMMARY}}"
            fi
            exit 1
          fi

      # 只在编完时删除；没编完或失败时保留（retention 3 天），供 resume_run_id 续编
      - name: 删除接力状态 artifact（几十 GB，留着只占配额）
        if: always() && steps.check.outputs.finished == 'true'
        env:
          GH_TOKEN: ${{{{ github.token }}}}
        run: |
          ids="$(gh api "repos/${{GITHUB_REPOSITORY}}/actions/runs/${{GITHUB_RUN_ID}}/artifacts?per_page=100" \\
            --jq '.artifacts[] | select(.name == "core-state-${{{{ inputs.target }}}}") | .id')"
          for id in ${{ids}}; do
            gh api -X DELETE "repos/${{GITHUB_REPOSITORY}}/actions/artifacts/${{id}}" || true
          done
"""


def main():
    out = [HEADER.format(stages=STAGES, budget_hint="290")]
    for n in range(1, STAGES + 1):
        if n == 1:
            needs = ""
            cond = ""
            restore = PREPARE
        else:
            needs = f"    needs: stage{n - 1}\n"
            # 上一段成功且明确没编完才继续；上一段编完/被跳过/失败时本段跳过
            cond = f"    if: needs.stage{n - 1}.outputs.finished == 'false'\n"
            restore = RESTORE
        out.append(STAGE.format(n=n, needs=needs, cond=cond, restore=restore))
    needs = ", ".join(f"stage{n}" for n in range(1, STAGES + 1))
    out.append(RESULT.format(needs=needs, stages=STAGES))
    print("".join(out), end="")


if __name__ == "__main__":
    main()
