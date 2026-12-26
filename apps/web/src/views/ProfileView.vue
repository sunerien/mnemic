<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { RouterLink } from "vue-router";
import {
  ProfileHistorySchema,
  ProfileSection,
  prepareAgentsDocument,
  ProjectProfileSchema,
  type ApiClient,
  type ProjectProfile,
  type ProfileHistory,
} from "@mnemic/shared";
import { formatDateTime, formatValue } from "../lib/format.js";

const props = defineProps<{
  projectId: string;
  api: Pick<ApiClient, "getProjectProfile" | "listProfileVersions" | "downloadAgentsDocument">;
}>();
const titles = { stack: "技术栈", progress: "当前进展", issues: "待解决问题", other: "其他约定" };
const page = shallowRef<ProjectProfile>();
const sections = computed(() =>
  ProfileSection.options
    .map((key) => ({
      title: titles[key],
      entries: page.value?.entries.filter((row) => row.section === key) ?? [],
    }))
    .filter((group) => group.entries.length),
);
const versions = ref<ProfileHistory["versions"]>([]);
const cursor = ref<number | null>(null);
const failed = ref(false);
const historyFailed = ref(false);
const loadingHistory = ref(false);
let generation = 0;
let selection = 0;
const downloading = ref(false);
const downloadFailed = ref(false);
const latest = computed(
  () => !!page.value?.revision && page.value.revision === versions.value[0]?.revision,
);

async function download() {
  const selected = page.value;
  if (!selected || !latest.value || downloading.value) return;
  const request = selection;
  const projectId = props.projectId;
  downloading.value = true;
  downloadFailed.value = false;
  try {
    const text = await props.api.downloadAgentsDocument(projectId);
    if (request !== selection) return;
    // Re-check visible facts too. A source can be withdrawn before the next publication.
    const expected = await prepareAgentsDocument("", projectId, selected);
    if (request !== selection) return;
    if (text !== expected.text) throw Error();
    const link = globalThis.document.createElement("a");
    link.download = "AGENTS.md";
    const url = globalThis.URL.createObjectURL(
      new globalThis.Blob([text], { type: "text/markdown;charset=utf-8" }),
    );
    try {
      link.href = url;
      link.click();
    } finally {
      globalThis.URL.revokeObjectURL(url);
    }
  } catch {
    if (request === selection) downloadFailed.value = true;
  } finally {
    if (request === selection) downloading.value = false;
  }
}

async function more() {
  const before = cursor.value;
  if (!before || loadingHistory.value) return;
  const active = generation;
  loadingHistory.value = true;
  historyFailed.value = false;
  try {
    const result = await props.api.listProfileVersions(props.projectId, before);
    if (active !== generation) return;
    const history = ProfileHistorySchema.parse(result);
    let previous = before;
    for (const item of history.versions) {
      if (item.revision >= previous) throw Error();
      previous = item.revision;
    }
    if (
      history.project_id !== props.projectId.toLowerCase() ||
      (history.next_before !== null && history.next_before !== history.versions.at(-1)?.revision)
    )
      throw Error();
    versions.value.push(...history.versions);
    cursor.value = history.next_before;
  } catch {
    if (active === generation) historyFailed.value = true;
  } finally {
    if (active === generation) loadingHistory.value = false;
  }
}

async function load(revision?: number) {
  const request = ++selection;
  downloading.value = false;
  downloadFailed.value = false;
  page.value = undefined;
  failed.value = false;
  if (revision === undefined) {
    generation++;
    versions.value = [];
    loadingHistory.value = false;
    cursor.value = null;
    historyFailed.value = false;
  }
  try {
    const raw = await props.api.getProjectProfile(props.projectId, revision);
    if (request !== selection) return;
    const result = ProjectProfileSchema.parse(raw);
    if (
      result.project_id !== props.projectId.toLowerCase() ||
      (revision !== undefined && result.revision !== revision) ||
      (result.revision === 0) !== (result.compiled_at === null)
    )
      throw Error();
    page.value = result;
    if (revision === undefined && result.compiled_at) {
      versions.value = [{ revision: result.revision, compiled_at: result.compiled_at }];
      if (result.revision > 1) {
        cursor.value = result.revision;
        void more();
      }
    }
  } catch {
    if (request === selection) failed.value = true;
  }
}
watch([() => props.projectId, () => props.api], () => void load(), { immediate: true });
onBeforeUnmount(() => {
  generation++;
  selection++;
});
</script>

<template>
  <div class="flex flex-wrap items-center gap-3">
    <h1 class="mr-auto text-2xl font-semibold tracking-tight">项目画像</h1>
    <button
      v-if="latest"
      type="button"
      aria-label="下载 AGENTS.md"
      class="rounded-md bg-zinc-950 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-800 disabled:opacity-60"
      :disabled="downloading"
      @click="download"
    >
      {{ downloading ? "正在下载…" : "下载 AGENTS.md" }}
    </button>
    <button
      type="button"
      aria-label="刷新画像"
      class="rounded-md border border-zinc-300 bg-white px-4 py-2 text-sm font-medium hover:bg-zinc-100"
      @click="load()"
    >
      刷新
    </button>
  </div>
  <p v-if="downloadFailed" role="alert" class="mt-3 text-sm text-red-700">
    下载失败，请刷新画像后重试。
  </p>
  <div class="mt-6 grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_16rem]">
    <aside v-if="versions.length" class="min-w-0 md:col-start-2 md:row-start-1">
      <h2 class="mb-2 text-sm font-semibold">版本历史</h2>
      <div class="flex gap-1 overflow-auto pb-2 md:max-h-[65vh] md:flex-col">
        <button
          v-for="(version, index) in versions"
          :key="version.revision"
          type="button"
          :aria-label="'查看版本 ' + version.revision"
          :aria-pressed="page?.revision === version.revision"
          class="shrink-0 rounded-lg border border-transparent px-3 py-2 text-left text-sm hover:bg-zinc-100 aria-pressed:border-record-100 aria-pressed:bg-record-50 aria-pressed:text-record-700"
          @click="load(version.revision)"
        >
          <span class="font-medium">版本 {{ version.revision }}</span>
          <span v-if="index === 0" class="ml-2 text-xs">最新</span>
          <time class="mt-1 block font-mono text-xs text-zinc-600" :datetime="version.compiled_at">
            {{ formatDateTime(version.compiled_at) }}
          </time>
        </button>
        <button
          v-if="cursor"
          type="button"
          class="shrink-0 p-2 text-sm text-record-700 hover:underline"
          :disabled="loadingHistory"
          @click="more"
        >
          {{ historyFailed ? "重试加载历史版本" : loadingHistory ? "加载中…" : "加载更早版本" }}
        </button>
      </div>
    </aside>
    <article
      class="min-w-0 rounded-xl border border-zinc-200 bg-white p-5 sm:p-7"
      aria-live="polite"
    >
      <p v-if="failed" role="alert" class="text-sm text-red-700">无法加载项目画像，请刷新重试。</p>
      <p v-else-if="!page" class="text-sm text-zinc-500">正在读取画像…</p>
      <template v-else-if="!page.revision">
        <h2 class="font-semibold">暂无项目画像</h2>
        <p class="mt-2 text-sm text-zinc-600">项目有了画像类记忆后，后台会自动生成首个版本。</p>
      </template>
      <template v-else>
        <div class="flex flex-wrap items-center gap-3 text-xs">
          <span class="rounded bg-record-50 px-2 py-1 font-medium text-record-700">
            版本 {{ page.revision }}
          </span>
          <span class="font-mono text-zinc-600">{{ formatDateTime(page.compiled_at) }}</span>
          <span class="text-zinc-600">{{ page.entries.length }} 条记忆</span>
        </div>
        <p v-if="page.unavailable_count" class="mt-4 text-sm text-zinc-600">
          {{ page.unavailable_count }} 条来源已不可用，相关内容已隐藏。
        </p>
        <p v-else-if="!sections.length" class="mt-4 text-sm text-zinc-600">
          此版本没有画像类记忆。
        </p>
        <section
          v-for="group in sections"
          :key="group.title"
          class="mt-6 border-t border-zinc-100 pt-5"
        >
          <h2 class="text-lg font-semibold">{{ group.title }}</h2>
          <dl class="mt-3 grid gap-4 [overflow-wrap:anywhere]">
            <div
              v-for="row in group.entries"
              :key="row.version_id"
              class="grid items-baseline gap-1 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-5"
            >
              <dt class="text-sm text-valid-700">
                <RouterLink
                  :to="'/memories/' + row.belief_id"
                  class="underline-offset-4 hover:underline"
                >
                  {{ row.subject }} · {{ row.attribute }}
                </RouterLink>
              </dt>
              <dd class="whitespace-pre-wrap leading-7">{{ formatValue(row.value) }}</dd>
            </div>
          </dl>
        </section>
      </template>
    </article>
  </div>
</template>
