#!/bin/bash
# Review probe: diff the prototype's rendered main-page outlines against the harness outlines of the "full" fixture.
P=/tmp/claude-1001/-home-alex/a190be06-49b7-49ff-9558-1b7e9c59f2f3/scratchpad/proto/rendered
O=/home/alex/.dsh/forge-subscription/tools/panel-harness/out/02-full
norm_proto() { awk '/^  div.p-page/{on=1} /^## #overlay/{on=0} on' "$1" | sed -E 's/^  //; s/ src="[^"]*"//; s/ \[\]//; s/更新于 [0-9: APM]+/更新于 T/' ; }
norm_new() { awk '/^      div.p-page/{on=1} /^## 浮动层/{on=0} on' "$1" | sed -E 's/^      //; s/ src="[^"]*"//; s/ data-(series|state|account|provider|action|method)="[^"]*"//g; s/ aria-hidden="true"//; s/div.p-page.fsub-main/div.p-page/; s/ \[\]//; s/更新于 [0-9:]+/更新于 T/' ; }
i=0
for id in whale kimi gpt xiaoke gemini fox grok; do
  names=(DeepSeek Kimi Codex Claude Gemini GLM Grok)
  a=$(ls $P/optimized-pick-$i-*.txt); b=$(ls $O/0$((i+2))-选中-$id.txt)
  echo "=== $id: $(basename $a) vs $(basename $b)"
  diff <(norm_proto "$a") <(norm_new "$b")
  i=$((i+1))
done
