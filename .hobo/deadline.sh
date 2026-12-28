set -euo pipefail
end=$((SECONDS + 145))
while (( SECONDS < end )); do
  if rows=$(curl --fail --silent --show-error --max-time 7 -H "Authorization: Bearer $GH_TOKEN" "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/attempts/$GITHUB_RUN_ATTEMPT/jobs"); then
    row=$(jq -ce '[.jobs[] | select(.name=="native-payload")] | if length>1 then error("duplicate") elif length==1 then .[0] else {} end' <<<"$rows")
    jq '{id,status,conclusion,runner_id,runner_name,labels}' <<<"$row"
    if jq -e '.status=="completed"' <<<"$row" >/dev/null; then
      jq -e --arg sha "$GITHUB_SHA" --arg run "$GITHUB_RUN_ID" '
        .head_sha==$sha and (.run_id|tostring)==$run and .run_attempt==1
        and .conclusion=="success" and .runner_id>0 and (.runner_name|startswith("jog-")) and .labels==["jog"]
        and ([.steps[]|select(.conclusion=="success")|.name] as $s |
        (["Claim payload","Run measured action","Check cleanup and settle"] - $s |length)==0)' <<<"$row" >/dev/null
      exit 0
    fi
  fi
  sleep 4
done
echo "::error::Jog deadline expired. Cancel the pending matrix job."
exit 1
