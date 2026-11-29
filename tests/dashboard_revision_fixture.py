"""Observe a real external mutation and the dashboard's ensuing revision and shell reads."""
import uuid
from urllib.parse import urlsplit

from playwright.sync_api import expect


def static_preview_body(file):
    body = file.read_bytes()
    if file.name == "index.html":
        return body.replace(b"<html ", b'<html data-autoskill-preview="true" ', 1)
    return body


def capture_event_revisions(page):
    page.add_init_script("""
        window.dashboardRevisions = [];
        const NativeEventSource = window.EventSource;
        window.EventSource = class extends NativeEventSource {
            constructor(...args) {
                super(...args);
                this.addEventListener('revision', event => {
                    window.dashboardRevisions.push(JSON.parse(event.data).revision);
                    if (window.dashboardRevisions.length > 32) window.dashboardRevisions.shift();
                });
            }
        };
    """)


def change_project_and_wait_for_ui(test, project_id):
    before = test.client.get('/api/state-revision').json()['revision']
    category = 'External revision ' + uuid.uuid4().hex
    with test.page.expect_response(lambda response: urlsplit(response.url).path == '/api/status'):
        response = test.client.patch('/api/projects/' + project_id, json={'category': category})
        test.assertEqual(response.status_code, 200, response.text)
        after_revision = test.client.get('/api/state-revision').json()['revision']
        test.assertNotEqual(after_revision, before)
        test.page.wait_for_function('revision => window.dashboardRevisions.includes(revision)', arg=after_revision)
    expect(test.page.locator('#view')).not_to_have_attribute('aria-busy', 'true')
    return category
