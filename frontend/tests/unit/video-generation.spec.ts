// Load the lazy route pages up front: compiling them inside the first test can exceed its timeout.
import '@/tools/video-generation/JobPage.vue';
import '@/tools/video-generation/VideoGenerationPage.vue';

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';

import App from '@/App.vue';
import { createI18nInstance } from '@/i18n';
import en from '@/i18n/en.json';
import { createAppRouter } from '@/router';
import type { ToolModule } from '@/tools';
import * as tool from '@/tools/video-generation/index';
import { RECENT_CLIPS_KEY, type RecentClip } from '@/tools/video-generation/recentClips';

const OPTIONS = {
  durations_s: [5, 6, 7, 8, 9, 10],
  default_duration_s: 8,
  aspect_ratios: ['9:16', '16:9'],
  resolutions: ['1080p', '720p'],
  max_pictures: 3,
  max_picture_bytes: 1000,
  picture_types: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'],
  max_prompt_chars: 2000,
  price_per_second_usd: { '720p': 0.1, '1080p': 0.15 },
  price_per_picture_usd: 0.002,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function jobBody(overrides: Record<string, unknown> = {}) {
  return {
    job_id: 'j1',
    tool_id: 'video_generation',
    state: 'queued',
    upload: null,
    queue_position: 2,
    failure_reason: null,
    result: null,
    ...overrides,
  };
}

const TTL_HOURS = 24;
const SOURCE_API = '/api/tools/video_generation/jobs/j0';
const SOURCE_INPUTS = {
  prompt: 'slow zoom into picture 1',
  duration_s: 6,
  aspect_ratio: '16:9',
  resolution: '720p',
  pictures: [1, 2, 3].map((n) => `${SOURCE_API}/pictures/${n}`),
};

let optionsReply: () => Response;
let toolsReply: () => Response;
let configReply: () => Response;
let jobReplies: Record<string, () => Response>;
let createReply: () => Response;
let inputsReply: () => Response;
let pictureReply: (n: string) => Response;
let fetchMock: ReturnType<typeof vi.fn>;

function stubFetch() {
  fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/tools') return Promise.resolve(toolsReply());
    if (url === '/api/tools/video_generation/options') return Promise.resolve(optionsReply());
    if (url === '/api/tools/video_generation/jobs' && init?.method === 'POST') {
      return Promise.resolve(createReply());
    }
    if (url === '/api/config') return Promise.resolve(configReply());
    if (url === `${SOURCE_API}/inputs`) return Promise.resolve(inputsReply());
    const picturePart = url.startsWith(`${SOURCE_API}/pictures/`)
      ? url.split('/').pop()
      : undefined;
    if (picturePart !== undefined) return Promise.resolve(pictureReply(picturePart));
    if (url === '/api/jobs/j1/cancel') {
      return Promise.resolve(json(202, jobBody({ state: 'cancelled', queue_position: null })));
    }
    const reply = jobReplies[url];
    if (reply) return Promise.resolve(reply());
    if (url === '/api/jobs/j1') return Promise.resolve(json(200, jobBody()));
    return Promise.resolve(json(404, { error: { code: 'job_not_found', message: 'x' } }));
  });
  vi.stubGlobal('fetch', fetchMock);
}

const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

async function mountAt(path = '/tools/video-generation'): Promise<{
  wrapper: VueWrapper;
  current: () => string;
}> {
  const router = createAppRouter(createMemoryHistory(), [tool as ToolModule]);
  await router.push(path);
  await router.isReady();
  const wrapper = mount(App, {
    attachTo: document.body,
    global: { plugins: [router, createI18nInstance()] },
  });
  await flushPromises();
  return { wrapper, current: () => router.currentRoute.value.fullPath };
}

function picture(name: string, type = 'image/png', size = 10): File {
  return new File([new Uint8Array(size)], name, { type });
}

async function pick(wrapper: VueWrapper, ...files: File[]): Promise<void> {
  const input = wrapper.get('[data-test="picture-input"]');
  Object.defineProperty(input.element, 'files', { value: files, configurable: true });
  await input.trigger('change');
  await flushPromises();
}

async function type(wrapper: VueWrapper, prompt: string): Promise<void> {
  await wrapper.get('[data-test="prompt"]').setValue(prompt);
}

const names = (wrapper: VueWrapper) =>
  wrapper
    .findAll('[data-test="picture"] img')
    .map((img) => img.attributes('src')?.replace('blob:', ''));

beforeEach(() => {
  localStorage.clear();
  optionsReply = () => json(200, OPTIONS);
  toolsReply = () =>
    json(200, [{ id: 'video_generation', name: 'Video Generation', description: 'x' }]);
  configReply = () => json(200, { job_ttl_hours: TTL_HOURS });
  jobReplies = {};
  createReply = () => json(201, { job_id: 'j1' });
  inputsReply = () => json(200, SOURCE_INPUTS);
  pictureReply = (n) => new Response(new Blob([`bytes-${n}`], { type: 'image/jpeg' }));
  Object.assign(URL, {
    createObjectURL: vi.fn((file: File) => `blob:${file.name}`),
    revokeObjectURL: vi.fn(),
  });
  stubFetch();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('video generation module', () => {
  it('has the backend id, both routes and the home-card labels', () => {
    expect(tool.id).toBe('video_generation');
    expect(tool.routes.map((r) => r.path)).toEqual([
      '/tools/video-generation',
      '/tools/video-generation/jobs/:id',
    ]);
    expect(tool.labels).toEqual({
      name: 'tools.video_generation.name',
      description: 'tools.video_generation.description',
    });
  });
});

describe('video generation form', () => {
  it('shows the defaults: 8 s, vertical, 1080p, and offers the provider durations', async () => {
    const { wrapper } = await mountAt();
    expect(wrapper.text()).toContain(en.videoGeneration.heading);
    const select = wrapper.get<HTMLSelectElement>('[data-test="duration"]');
    expect(select.element.value).toBe('8');
    expect(select.findAll('option').map((o) => o.element.value)).toEqual(
      OPTIONS.durations_s.map(String),
    );
    expect(wrapper.get<HTMLInputElement>('[data-test="aspect-9:16"]').element.checked).toBe(true);
    expect(wrapper.get<HTMLInputElement>('[data-test="resolution-1080p"]').element.checked).toBe(
      true,
    );
    wrapper.unmount();
  });

  it('counts the prompt against the maximum and caps its length', async () => {
    const { wrapper } = await mountAt();
    await type(wrapper, 'hello');
    expect(wrapper.get('[data-test="prompt-count"]').text()).toBe('5 / 2000');
    expect(wrapper.get('[data-test="prompt"]').attributes('maxlength')).toBe('2000');
    wrapper.unmount();
  });

  it('disables Generate for an empty or blank prompt, with or without pictures', async () => {
    const { wrapper } = await mountAt();
    const generate = wrapper.get<HTMLButtonElement>('[data-test="generate"]');
    expect(generate.element.disabled).toBe(true);
    await type(wrapper, '   ');
    expect(generate.element.disabled).toBe(true);
    await pick(wrapper, picture('a.png'));
    expect(generate.element.disabled).toBe(true);
    await type(wrapper, 'a clip');
    expect(generate.element.disabled).toBe(false);
    wrapper.unmount();
  });

  it('updates the estimate live from duration, resolution and picture count', async () => {
    const { wrapper } = await mountAt();
    const estimate = () => wrapper.get('[data-test="estimate"]').text();
    expect(estimate()).toBe('Estimated cost: about $1.20');
    await wrapper.get('[data-test="duration"]').setValue('5');
    expect(estimate()).toBe('Estimated cost: about $0.75');
    await wrapper.get('[data-test="resolution-720p"]').setValue(true);
    expect(estimate()).toBe('Estimated cost: about $0.50');
    await pick(wrapper, picture('a.png'), picture('b.png'));
    expect(estimate()).toBe('Estimated cost: about $0.504');
    wrapper.unmount();
  });

  it('says the cost is unknown when the options carry no price', async () => {
    optionsReply = () => json(200, { ...OPTIONS, price_per_second_usd: null });
    const { wrapper } = await mountAt();
    expect(wrapper.get('[data-test="estimate"]').text()).toBe(en.videoGeneration.estimateUnknown);
    expect(wrapper.text()).not.toContain('$');
    wrapper.unmount();
  });

  it('shows a catalog message when the options cannot be loaded and offers no Generate', async () => {
    optionsReply = () => json(500, { error: { code: 'internal_error', message: 'boom' } });
    const { wrapper } = await mountAt();
    expect(wrapper.get('[role="alert"]').text()).toBe(en.errors.codes.internal_error);
    expect(wrapper.find('[data-test="generate"]').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe('video generation when the tool is not configured', () => {
  it('shows the not-found page when /api/tools does not list the tool', async () => {
    toolsReply = () => json(200, [{ id: 'youtube_prep', name: 'YouTube Prep', description: 'x' }]);
    const { wrapper } = await mountAt();
    expect(wrapper.text()).toContain(en.notFound.title);
    expect(wrapper.text()).not.toContain(en.videoGeneration.heading);
    expect(wrapper.find('[data-test="generate"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows the not-found page when the options answer 404', async () => {
    optionsReply = () => json(404, { error: { code: 'not_found', message: 'x' } });
    const { wrapper } = await mountAt();
    expect(wrapper.text()).toContain(en.notFound.title);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="generate"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('still shows the form when the tool list cannot be read', async () => {
    toolsReply = () => json(500, { error: { code: 'internal_error', message: 'boom' } });
    const { wrapper } = await mountAt();
    expect(wrapper.find('[data-test="generate"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain(en.notFound.title);
    wrapper.unmount();
  });
});

describe('picture picker', () => {
  it('accepts the provider picture types and lists thumbnails with position numbers', async () => {
    const { wrapper } = await mountAt();
    expect(wrapper.get('[data-test="picture-input"]').attributes('accept')).toBe(
      OPTIONS.picture_types.join(','),
    );
    await pick(wrapper, picture('a.png'), picture('b.png'));
    const items = wrapper.findAll('[data-test="picture"]');
    expect(items).toHaveLength(2);
    expect(items[0]!.text()).toContain('1');
    expect(items[1]!.text()).toContain('2');
    expect(names(wrapper)).toEqual(['a.png', 'b.png']);
    wrapper.unmount();
  });

  it('moves and removes pictures, and sends them in the order shown', async () => {
    const { wrapper } = await mountAt();
    await pick(wrapper, picture('a.png'), picture('b.png'), picture('c.png'));
    await wrapper.findAll('[data-test="move-up"]')[2]!.trigger('click');
    expect(names(wrapper)).toEqual(['a.png', 'c.png', 'b.png']);
    await wrapper.findAll('[data-test="move-down"]')[0]!.trigger('click');
    expect(names(wrapper)).toEqual(['c.png', 'a.png', 'b.png']);
    await wrapper.findAll('[data-test="remove"]')[1]!.trigger('click');
    expect(names(wrapper)).toEqual(['c.png', 'b.png']);

    await type(wrapper, 'picture 2 then picture 1');
    await wrapper.get('[data-test="generate"]').trigger('click');
    await flushPromises();

    const [path, init] = posts()[0]!;
    expect(path).toBe('/api/tools/video_generation/jobs');
    const form = init.body as FormData;
    expect((form.getAll('pictures') as File[]).map((f) => f.name)).toEqual(['c.png', 'b.png']);
    wrapper.unmount();
  });

  it('reorders by dropping a picture on another and sends them in that order', async () => {
    const { wrapper } = await mountAt();
    await pick(wrapper, picture('a.png'), picture('b.png'), picture('c.png'));
    const items = () => wrapper.findAll('[data-test="picture"]');
    expect(items().every((item) => item.attributes('draggable') === 'true')).toBe(true);

    await items()[0]!.trigger('dragstart');
    await items()[2]!.trigger('dragover');
    expect(items()[2]!.classes()).toContain('drop-target');
    await items()[2]!.trigger('drop');
    expect(names(wrapper)).toEqual(['b.png', 'c.png', 'a.png']);
    expect(items().some((item) => item.classes().includes('drop-target'))).toBe(false);

    await items()[2]!.trigger('dragstart');
    await items()[0]!.trigger('drop');
    expect(names(wrapper)).toEqual(['a.png', 'b.png', 'c.png']);

    // Dropping on itself, or a drop that did not start from a picture, changes nothing.
    await items()[1]!.trigger('dragstart');
    await items()[1]!.trigger('drop');
    await items()[1]!.trigger('dragend');
    await items()[0]!.trigger('drop');
    expect(names(wrapper)).toEqual(['a.png', 'b.png', 'c.png']);

    await items()[0]!.trigger('dragstart');
    await items()[1]!.trigger('drop');
    await type(wrapper, 'picture 2 then picture 1');
    await wrapper.get('[data-test="generate"]').trigger('click');
    await flushPromises();
    const form = posts()[0]![1].body as FormData;
    expect((form.getAll('pictures') as File[]).map((f) => f.name)).toEqual([
      'b.png',
      'a.png',
      'c.png',
    ]);
    wrapper.unmount();
  });

  it('disables the edge moves so a picture cannot leave the list', async () => {
    const { wrapper } = await mountAt();
    await pick(wrapper, picture('a.png'), picture('b.png'));
    const up = wrapper.findAll<HTMLButtonElement>('[data-test="move-up"]');
    const down = wrapper.findAll<HTMLButtonElement>('[data-test="move-down"]');
    expect(up[0]!.element.disabled).toBe(true);
    expect(down[1]!.element.disabled).toBe(true);
    expect(up[1]!.element.disabled).toBe(false);
    expect(down[0]!.element.disabled).toBe(false);
    wrapper.unmount();
  });

  it('gives every control an accessible name with the picture position', async () => {
    const { wrapper } = await mountAt();
    await pick(wrapper, picture('a.png'), picture('b.png'));
    expect(wrapper.findAll('[data-test="move-up"]')[1]!.attributes('aria-label')).toBe(
      'Move picture 2 up',
    );
    expect(wrapper.findAll('[data-test="remove"]')[0]!.attributes('aria-label')).toBe(
      'Remove picture 1',
    );
    wrapper.unmount();
  });

  it('refuses pictures over the maximum count with a catalog message', async () => {
    const { wrapper } = await mountAt();
    await pick(wrapper, picture('a.png'), picture('b.png'), picture('c.png'), picture('d.png'));
    expect(names(wrapper)).toEqual(['a.png', 'b.png', 'c.png']);
    expect(wrapper.get('[data-test="picture-error"]').text()).toBe('You can add up to 3 pictures.');
    expect(wrapper.get<HTMLButtonElement>('[data-test="add-pictures"]').element.disabled).toBe(
      true,
    );
    wrapper.unmount();
  });

  it('refuses a picture over the size limit, and keeps the valid ones', async () => {
    const { wrapper } = await mountAt();
    await pick(
      wrapper,
      picture('big.png', 'image/png', 1001),
      picture('ok.png', 'image/png', 1000),
    );
    expect(names(wrapper)).toEqual(['ok.png']);
    expect(wrapper.get('[data-test="picture-error"]').text()).toBe(
      'This picture is too large. The maximum size is 0.001 MB.',
    );
    wrapper.unmount();
  });

  it('refuses a file type the provider does not take, and an empty file', async () => {
    const { wrapper } = await mountAt();
    await pick(wrapper, picture('doc.pdf', 'application/pdf'));
    expect(names(wrapper)).toEqual([]);
    expect(wrapper.get('[data-test="picture-error"]').text()).toBe(
      en.videoGeneration.pictures.unsupported,
    );
    await pick(wrapper, picture('empty.png', 'image/png', 0));
    expect(names(wrapper)).toEqual([]);
    wrapper.unmount();
  });

  it('clears the message once a valid picture is added', async () => {
    const { wrapper } = await mountAt();
    await pick(wrapper, picture('doc.pdf', 'application/pdf'));
    await pick(wrapper, picture('a.png'));
    expect(wrapper.find('[data-test="picture-error"]').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe('submitting', () => {
  it('sends the prompt and options as typed, appends no picture part without pictures, and opens the job', async () => {
    const { wrapper, current } = await mountAt();
    await type(wrapper, '  slow zoom  ');
    await wrapper.get('[data-test="duration"]').setValue('6');
    await wrapper.get('[data-test="aspect-16:9"]').setValue(true);
    await wrapper.get('[data-test="resolution-720p"]').setValue(true);
    await wrapper.get('[data-test="generate"]').trigger('click');
    await flushPromises();

    const form = posts()[0]![1].body as FormData;
    expect(form.get('prompt')).toBe('  slow zoom  ');
    expect(form.get('duration_s')).toBe('6');
    expect(form.get('aspect_ratio')).toBe('16:9');
    expect(form.get('resolution')).toBe('720p');
    expect(form.has('pictures')).toBe(false);
    await vi.waitFor(() => expect(current()).toBe('/tools/video-generation/jobs/j1'));
    wrapper.unmount();
  });

  it('shows the catalog message for an API error code and stays on the form', async () => {
    createReply = () => json(422, { error: { code: 'invalid_picture', message: 'server text' } });
    const { wrapper, current } = await mountAt();
    await type(wrapper, 'a clip');
    await wrapper.get('[data-test="generate"]').trigger('click');
    await flushPromises();
    const alert = wrapper.get('[data-test="submit-error"]');
    expect(alert.text()).toBe(en.errors.codes.invalid_picture);
    expect(alert.text()).not.toContain('server text');
    expect(current()).toBe('/tools/video-generation');
    expect(wrapper.get<HTMLButtonElement>('[data-test="generate"]').element.disabled).toBe(false);
    wrapper.unmount();
  });

  it('cannot be submitted twice while the request is in flight', async () => {
    let resolve!: (r: Response) => void;
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? new Promise<Response>((r) => (resolve = r))
        : Promise.resolve(json(200, OPTIONS)),
    );
    const { wrapper } = await mountAt();
    await type(wrapper, 'a clip');
    await wrapper.get('[data-test="generate"]').trigger('click');
    expect(wrapper.get<HTMLButtonElement>('[data-test="generate"]').element.disabled).toBe(true);
    expect(wrapper.get('[data-test="generate"]').text()).toBe(en.videoGeneration.submitting);
    await wrapper.get('[data-test="generate"]').trigger('click');
    expect(posts()).toHaveLength(1);
    resolve(json(201, { job_id: 'j1' }));
    await flushPromises();
    wrapper.unmount();
  });
});

const HOUR_MS = 3_600_000;

function stored(...clips: Array<[string, string, number?]>): RecentClip[] {
  const entries = clips.map(([job_id, prompt, hoursAgo = 1]) => ({
    job_id,
    prompt,
    created_at: new Date(Date.now() - hoursAgo * HOUR_MS).toISOString(),
  }));
  localStorage.setItem(RECENT_CLIPS_KEY, JSON.stringify(entries));
  return entries;
}

const storedIds = () =>
  (JSON.parse(localStorage.getItem(RECENT_CLIPS_KEY) ?? '[]') as RecentClip[]).map((c) => c.job_id);

const entries = (wrapper: VueWrapper) => wrapper.findAll('[data-test="recent-clip"]');

describe('recent clips', () => {
  it('lists the stored clips newest first with prompt, status and a link to the job page', async () => {
    stored(['j-new', 'A cat on a roof', 1], ['j-old', 'A slow sunrise', 2]);
    jobReplies['/api/jobs/j-new'] = () => json(200, jobBody({ job_id: 'j-new', state: 'queued' }));
    jobReplies['/api/jobs/j-old'] = () =>
      json(200, jobBody({ job_id: 'j-old', state: 'generating', queue_position: null }));
    const { wrapper } = await mountAt();

    expect(wrapper.get('[data-test="recent-heading"]').text()).toBe(
      en.videoGeneration.recent.heading,
    );
    const items = entries(wrapper);
    expect(items).toHaveLength(2);
    expect(items[0]!.text()).toContain('A cat on a roof');
    expect(items[0]!.get('[data-test="recent-status"]').text()).toBe(
      en.videoGeneration.recent.status.queued,
    );
    expect(items[1]!.text()).toContain('A slow sunrise');
    expect(items[1]!.get('[data-test="recent-status"]').text()).toBe(
      en.videoGeneration.recent.status.generating,
    );
    expect(items[0]!.attributes('href')).toBe('/tools/video-generation/jobs/j-new');
    expect(items[1]!.attributes('href')).toBe('/tools/video-generation/jobs/j-old');
    wrapper.unmount();
  });

  it('shows a thumbnail for a ready clip only, and a status label for failed and cancelled', async () => {
    stored(['j-done', 'ready', 1], ['j-fail', 'failed', 2], ['j-cancel', 'cancelled', 3]);
    jobReplies['/api/jobs/j-done'] = () => json(200, jobBody({ job_id: 'j-done', state: 'done' }));
    jobReplies['/api/jobs/j-fail'] = () =>
      json(200, jobBody({ job_id: 'j-fail', state: 'failed', failure_reason: 'x' }));
    jobReplies['/api/jobs/j-cancel'] = () =>
      json(200, jobBody({ job_id: 'j-cancel', state: 'cancelled' }));
    const { wrapper } = await mountAt();

    const [done, failed, cancelled] = entries(wrapper);
    const thumb = done!.get('img');
    expect(thumb.attributes('src')).toBe('/api/tools/video_generation/jobs/j-done/thumbnail');
    expect(thumb.attributes('alt')).toBe(en.videoGeneration.recent.thumbnail);
    expect(done!.get('[data-test="recent-status"]').text()).toBe(
      en.videoGeneration.recent.status.done,
    );
    expect(failed!.find('img').exists()).toBe(false);
    expect(failed!.get('[data-test="recent-status"]').text()).toBe(
      en.videoGeneration.recent.status.failed,
    );
    expect(cancelled!.find('img').exists()).toBe(false);
    expect(cancelled!.get('[data-test="recent-status"]').text()).toBe(
      en.videoGeneration.recent.status.cancelled,
    );
    wrapper.unmount();
  });

  it('removes an entry whose job is gone, silently', async () => {
    stored(['j1', 'kept', 1], ['gone', 'expired job', 2]);
    jobReplies['/api/jobs/gone'] = () =>
      json(404, { error: { code: 'job_not_found', message: 'x' } });
    const { wrapper } = await mountAt();

    expect(entries(wrapper)).toHaveLength(1);
    expect(wrapper.text()).not.toContain('expired job');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(storedIds()).toEqual(['j1']);
    wrapper.unmount();
  });

  it('keeps an entry, without a status, when its job cannot be read right now', async () => {
    stored(['j1', 'still here', 1]);
    jobReplies['/api/jobs/j1'] = () =>
      json(500, { error: { code: 'internal_error', message: 'x' } });
    const { wrapper } = await mountAt();

    const [item] = entries(wrapper);
    expect(item!.text()).toContain('still here');
    expect(item!.find('[data-test="recent-status"]').exists()).toBe(false);
    expect(storedIds()).toEqual(['j1']);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('drops entries older than the retention period without asking the server', async () => {
    stored(['j1', 'fresh', 1], ['stale', 'too old', TTL_HOURS + 1]);
    const { wrapper } = await mountAt();

    expect(entries(wrapper)).toHaveLength(1);
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/api/jobs/stale');
    wrapper.unmount();
  });

  it('shows the empty message when nothing is stored', async () => {
    const { wrapper } = await mountAt();
    expect(entries(wrapper)).toHaveLength(0);
    expect(wrapper.get('[data-test="recent-empty"]').text()).toBe(en.videoGeneration.recent.empty);
    wrapper.unmount();
  });

  it('shows an empty list, and the form still works, when storage throws', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
      removeItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
    });
    const { wrapper, current } = await mountAt();
    expect(entries(wrapper)).toHaveLength(0);
    expect(wrapper.find('[data-test="recent-empty"]').exists()).toBe(true);

    await type(wrapper, 'a clip');
    await wrapper.get('[data-test="generate"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(current()).toBe('/tools/video-generation/jobs/j1'));
    wrapper.unmount();
  });

  it('states the retention period from the server configuration', async () => {
    configReply = () => json(200, { job_ttl_hours: 48 });
    const { wrapper } = await mountAt();
    expect(wrapper.get('[data-test="retention"]').text()).toBe('Clips are deleted after 48 h.');
    wrapper.unmount();
  });

  it('adds a started clip to the list before opening its page', async () => {
    const { wrapper, current } = await mountAt();
    await type(wrapper, 'x'.repeat(100));
    await wrapper.get('[data-test="generate"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(current()).toBe('/tools/video-generation/jobs/j1'));

    const list = JSON.parse(localStorage.getItem(RECENT_CLIPS_KEY) ?? '[]') as RecentClip[];
    expect(list.map((c) => c.job_id)).toEqual(['j1']);
    expect(list[0]!.prompt).toBe('x'.repeat(80));
    expect(Date.now() - Date.parse(list[0]!.created_at)).toBeLessThan(60_000);
    wrapper.unmount();
  });

  it('does not list a clip, but still opens it, when the retention period is unknown', async () => {
    configReply = () => json(500, { error: { code: 'internal_error', message: 'x' } });
    const { wrapper, current } = await mountAt();
    expect(wrapper.find('[data-test="retention"]').exists()).toBe(false);
    await type(wrapper, 'a clip');
    await wrapper.get('[data-test="generate"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(current()).toBe('/tools/video-generation/jobs/j1'));
    expect(storedIds()).toEqual([]);
    wrapper.unmount();
  });
});

describe('Try again', () => {
  const FROM = '/tools/video-generation?from=j0';
  const sourceCalls = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).startsWith(SOURCE_API));

  it('prefills the prompt, options and the pictures in their order', async () => {
    const { wrapper } = await mountAt(FROM);
    expect(wrapper.get<HTMLTextAreaElement>('[data-test="prompt"]').element.value).toBe(
      SOURCE_INPUTS.prompt,
    );
    expect(wrapper.get<HTMLSelectElement>('[data-test="duration"]').element.value).toBe('6');
    expect(wrapper.get<HTMLInputElement>('[data-test="aspect-16:9"]').element.checked).toBe(true);
    expect(wrapper.get<HTMLInputElement>('[data-test="resolution-720p"]').element.checked).toBe(
      true,
    );
    expect(names(wrapper)).toEqual(['picture-1.jpg', 'picture-2.jpg', 'picture-3.jpg']);
    expect(wrapper.get('[data-test="estimate"]').text()).toBe('Estimated cost: about $0.606');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('keeps the form defaults for an option the tool no longer offers', async () => {
    inputsReply = () => json(200, { ...SOURCE_INPUTS, duration_s: 99, resolution: '4k' });
    const { wrapper } = await mountAt(FROM);
    expect(wrapper.get<HTMLSelectElement>('[data-test="duration"]').element.value).toBe('8');
    expect(wrapper.get<HTMLInputElement>('[data-test="resolution-1080p"]').element.checked).toBe(
      true,
    );
    expect(wrapper.get<HTMLInputElement>('[data-test="aspect-16:9"]').element.checked).toBe(true);
    wrapper.unmount();
  });

  it('lets the pictures be reordered and removed like picked ones', async () => {
    const { wrapper } = await mountAt(FROM);
    await wrapper.findAll('[data-test="move-down"]')[0]!.trigger('click');
    await wrapper.findAll('[data-test="remove"]')[2]!.trigger('click');
    expect(names(wrapper)).toEqual(['picture-2.jpg', 'picture-1.jpg']);
    wrapper.unmount();
  });

  it('creates a new job and a new Recent clips entry, and never writes to the original', async () => {
    localStorage.setItem(
      RECENT_CLIPS_KEY,
      JSON.stringify([
        { job_id: 'j0', created_at: new Date().toISOString(), prompt: SOURCE_INPUTS.prompt },
      ]),
    );
    jobReplies['/api/jobs/j0'] = () => json(200, jobBody({ job_id: 'j0', state: 'done' }));
    const { wrapper, current } = await mountAt(FROM);
    await type(wrapper, 'slow zoom into picture 3');
    await wrapper.get('[data-test="generate"]').trigger('click');
    await flushPromises();
    await vi.waitFor(() => expect(current()).toBe('/tools/video-generation/jobs/j1'));

    expect(posts()).toHaveLength(1);
    expect(posts()[0]![0]).toBe('/api/tools/video_generation/jobs');
    const form = posts()[0]![1].body as FormData;
    expect(form.get('prompt')).toBe('slow zoom into picture 3');
    expect(form.get('duration_s')).toBe('6');
    expect(form.get('aspect_ratio')).toBe('16:9');
    expect(form.get('resolution')).toBe('720p');
    const sent = form.getAll('pictures') as File[];
    expect(sent.map((f) => f.name)).toEqual(['picture-1.jpg', 'picture-2.jpg', 'picture-3.jpg']);
    expect(sent.every((f) => f.type === 'image/jpeg')).toBe(true);
    expect(await sent[1]!.text()).toBe('bytes-2');
    // The original: only GETs of its inputs and pictures, and no write to it.
    const writes = fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url).includes('/j0') && init?.method !== undefined && init.method !== 'GET',
    );
    expect(writes).toEqual([]);
    expect(sourceCalls()).toHaveLength(4);
    expect(storedIds()).toEqual(['j1', 'j0']);
    wrapper.unmount();
  });

  it('holds Generate while the pictures load, so none is left out', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).startsWith(`${SOURCE_API}/pictures/`)) {
        return gate.then(() => pictureReply('1'));
      }
      if (url === `${SOURCE_API}/inputs`) return Promise.resolve(inputsReply());
      if (url === '/api/tools/video_generation/options') return Promise.resolve(optionsReply());
      if (url === '/api/config') return Promise.resolve(configReply());
      return Promise.resolve(json(init?.method === 'POST' ? 201 : 404, { job_id: 'j1' }));
    });
    const { wrapper } = await mountAt(FROM);
    expect(wrapper.text()).toContain(en.videoGeneration.pictures.loading);
    expect(wrapper.get<HTMLButtonElement>('[data-test="generate"]').element.disabled).toBe(true);
    release();
    await flushPromises();
    expect(wrapper.text()).not.toContain(en.videoGeneration.pictures.loading);
    expect(wrapper.get<HTMLButtonElement>('[data-test="generate"]').element.disabled).toBe(false);
    wrapper.unmount();
  });

  it('shows a catalog message and leaves an empty, usable form when the inputs are gone', async () => {
    inputsReply = () => json(404, { error: { code: 'job_not_found', message: 'server text' } });
    const { wrapper } = await mountAt(FROM);
    expect(wrapper.get('[role="alert"]').text()).toBe(en.videoGeneration.prefillFailed);
    expect(wrapper.text()).not.toContain('server text');
    expect(wrapper.get<HTMLTextAreaElement>('[data-test="prompt"]').element.value).toBe('');
    expect(wrapper.get<HTMLSelectElement>('[data-test="duration"]').element.value).toBe('8');
    expect(names(wrapper)).toEqual([]);
    await type(wrapper, 'a fresh clip');
    expect(wrapper.get<HTMLButtonElement>('[data-test="generate"]').element.disabled).toBe(false);
    wrapper.unmount();
  });

  it('keeps the prompt and options, and says so, when a picture cannot be fetched', async () => {
    pictureReply = (n) =>
      n === '2'
        ? json(404, { error: { code: 'job_not_found', message: 'x' } })
        : new Response(new Blob(['b'], { type: 'image/jpeg' }));
    const { wrapper } = await mountAt(FROM);
    expect(wrapper.get('[role="alert"]').text()).toBe(en.videoGeneration.pictures.loadFailed);
    expect(wrapper.get<HTMLTextAreaElement>('[data-test="prompt"]').element.value).toBe(
      SOURCE_INPUTS.prompt,
    );
    expect(wrapper.get<HTMLSelectElement>('[data-test="duration"]').element.value).toBe('6');
    expect(names(wrapper)).toEqual([]);
    expect(wrapper.get<HTMLButtonElement>('[data-test="generate"]').element.disabled).toBe(false);
    wrapper.unmount();
  });

  it('does not ask for any inputs without ?from', async () => {
    const { wrapper } = await mountAt();
    expect(sourceCalls()).toHaveLength(0);
    wrapper.unmount();
  });
});
