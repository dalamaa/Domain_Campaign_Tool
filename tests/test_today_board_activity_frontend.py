import json
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "app/static/js/pages/dashboard.js"
TEMPLATE = ROOT / "app/templates/dashboard.html"


def test_today_board_activity_controls_keep_price_and_date_explicit():
    source = SCRIPT.read_text()
    template = TEMPLATE.read_text()

    assert 'class="today-board-new-price"' in source
    assert 'class="today-board-action-date"' in source
    assert 'value="${price}"' in source
    assert 'value="${actionDate}"' in source
    assert 'value="${campaign.current_price}"' not in source
    assert 'id="today-board-review-save"' in template
    assert 'id="today-board-set-all-dates"' in template
    assert 'id="today-board-activity-modal"' in template
    assert 'id="today-board-activity-confirm"' in template
    assert 'class="today-board-col-email"' in template
    assert 'Email Used' in template
    assert 'todayBoardDrafts' in source
    assert 'todayBoardDrafts.delete(String(campaignId))' in source
    assert 'if (!input || input.value) return;' in source
    assert '"/api/dashboard/todays-campaigns/activity/preview"' in source
    assert '"/api/dashboard/todays-campaigns/activity"' in source
    assert 'event.returnValue = "You have unsaved Today Board activity drafts."' in source
    assert 'class="today-board-email-code"' in source
    assert '.join(", ")' in source
    assert 'class="today-board-shared-email-summary"' in source
    assert 'shared email accounts' in source


def test_today_board_action_inference_is_explicit_and_blank_price_has_no_action():
    node_script = f"""
const fs = require("fs");
const vm = require("vm");
const source = fs.readFileSync({json.dumps(str(SCRIPT))}, "utf8");
const context = {{
  document: {{ querySelectorAll: () => [], querySelector: () => null, addEventListener: () => {{}} }},
  fetch: async () => ({{ ok: true, json: async () => ({{}}) }}),
  window: {{ addEventListener: () => {{}} }},
  alert: () => {{}},
}};
vm.createContext(context);
vm.runInContext(source, context);
if (context.renderTodayBoardActionHint(1, 350, "") !== "") process.exit(1);
if (!context.renderTodayBoardActionHint(1, 350, "350").includes("FFU")) process.exit(2);
if (!context.renderTodayBoardActionHint(2, 350, "350").includes("FU")) process.exit(3);
if (!context.renderTodayBoardActionHint(2, 350, "300").includes("PR")) process.exit(4);
if (!context.renderTodayBoardActionHint(2, 350, "400").includes("Invalid")) process.exit(5);
"""
    result = subprocess.run(
        ["node", "-e", node_script],
        cwd=ROOT,
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
