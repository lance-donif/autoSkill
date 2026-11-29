"""Observe a real external mutation and the dashboard's ensuing revision and shell reads."""
import uuid

from playwright.sync_api import expect


def static_preview_body(file):
    body = file.read_bytes()
    if file.name == "index.html":
        return body.replace(b"<html ", b'<html data-autoskill-preview="true" ', 1)
    return body


def capture_event_revisions(page):
    page.add_init_script("""
        window.dashboardRevisions = [];
        window.dashboardRefreshSequence = -1;
        const nativeFetch = window.fetch;
        window.fetch = async function(...args) {
            const sequence = window.dashboardRevisions.at(-1)?.sequence ?? -1;
            const response = await nativeFetch.apply(this, args);
            if (response.ok && new URL(response.url).pathname === '/api/projects') {
                window.dashboardRefreshSequence = Math.max(window.dashboardRefreshSequence, sequence);
            }
            return response;
        };
        const NativeEventSource = window.EventSource;
        window.EventSource = class extends NativeEventSource {
            constructor(...args) {
                super(...args);
                this.addEventListener('revision', event => {
                    window.dashboardRevisions.push(JSON.parse(event.data));
                    if (window.dashboardRevisions.length > 32) window.dashboardRevisions.shift();
                });
            }
        };
    """)


def change_project_and_wait_for_ui(test, project_id):
    before = int(test.client.get('/api/state-revision').headers['X-AutoSkill-State-Sequence'])
    category = 'External revision ' + uuid.uuid4().hex
    response = test.client.patch('/api/projects/' + project_id, json={'category': category})
    test.assertEqual(response.status_code, 200, response.text)
    after = int(test.client.get('/api/state-revision').headers['X-AutoSkill-State-Sequence'])
    test.assertGreater(after, before)
    test.page.wait_for_function('sequence => window.dashboardRefreshSequence >= sequence', arg=after)
    expect(test.page.locator('#view')).not_to_have_attribute('aria-busy', 'true')
    return category
