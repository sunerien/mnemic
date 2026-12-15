<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import type { WebApi, LocalProject } from "./api.js";
import { isProjectId } from "./lib/project.js";
const props = defineProps<{
  api: Pick<
    WebApi,
    | "localProjects"
    | "createLocalProject"
    | "getConfig"
    | "createLocalProvider"
    | "createConversation"
    | "sendMessage"
    | "commitConversation"
  >;
}>();
const emit = defineEmits<{ enter: [id: string]; disconnect: [] }>();
const projects = ref<LocalProject[]>([]);
const selected = ref<LocalProject>();
const name = ref("");
const busy = ref(false),
  error = ref("");
const step = ref(0);
const labels = ["选择项目", "模型配置", "开始对话"];
const slots = ref<Awaited<ReturnType<WebApi["getConfig"]>>["slots"]>();
const textKey = ref(""),
  vectorKey = ref("");
const chatModel = ref("deepseek-chat"),
  embeddingModel = ref("text-embedding-v4");
const needText = computed(() => !slots.value?.chat || !slots.value?.extraction);
const needVector = computed(() => !slots.value?.embedding);
const prompt = ref(""),
  conversation = ref("");
const messages = ref<{ question: string; answer: string }[]>([]);
async function run(task: () => Promise<void>, failure: string) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await task();
  } catch (e) {
    error.value =
      e instanceof Error && e.message === "conflict"
        ? "名称已存在，请重新加载或选择已有项目。"
        : failure;
  } finally {
    busy.value = false;
  }
}
function load() {
  return run(async () => {
    projects.value = await props.api.localProjects();
  }, "无法读取项目，请检查服务或重新连接。");
}
onMounted(load);
function back() {
  textKey.value = vectorKey.value = prompt.value = conversation.value = "";
  messages.value = [];
  selected.value = undefined;
  step.value = 0;
  void load();
}
async function refresh() {
  const config = await props.api.getConfig();
  if (
    config.invalid_provider_ids?.length ||
    Object.values(config.slots).some((slot) => slot?.model === null)
  )
    throw Error();
  slots.value = config.slots;
  step.value = 1;
  return config;
}
function availableProviderName(baseName: string, providers: { name: string }[]) {
  const taken = new Set(providers.map((provider) => provider.name));
  let candidate = baseName;
  for (let suffix = 2; taken.has(candidate); suffix++) {
    candidate = baseName + "-" + suffix;
  }
  return candidate;
}
function select(project?: LocalProject) {
  return run(async () => {
    const p = project ?? (await props.api.createLocalProject(name.value.trim()));
    if (!isProjectId(p.id)) throw Error();
    selected.value = p;
    if (!project) {
      projects.value.unshift(p);
      name.value = "";
    }
    await refresh();
  }, "无法读取模型配置，请检查服务及已保存的 Provider。");
}
function configure() {
  return run(async () => {
    try {
      let config = await refresh();
      if (needText.value) {
        const models: Record<string, string> = {};
        if (!slots.value?.chat) models.chat = chatModel.value.trim();
        if (!slots.value?.extraction) models.extraction = chatModel.value.trim();
        await props.api.createLocalProvider({
          name: availableProviderName("local-deepseek", config.providers),
          base_url: "https://api.deepseek.com/v1",
          models,
          api_key: textKey.value.trim(),
        });
        textKey.value = "";
        config = await refresh();
      }
      if (needVector.value) {
        await props.api.createLocalProvider({
          name: availableProviderName("local-dashscope", config.providers),
          base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          models: { embedding: embeddingModel.value.trim() },
          api_key: vectorKey.value.trim(),
        });
        vectorKey.value = "";
        await refresh();
      }
      if (needText.value || needVector.value) throw Error();
      step.value = 2;
    } finally {
      textKey.value = vectorKey.value = "";
    }
  }, "配置未完成。已保存的配置会保留，请重新加载后再试。");
}
function send() {
  const question = prompt.value.trim(),
    id = selected.value?.id;
  if (!id || !question) return;
  return run(async () => {
    if (!conversation.value) {
      const created = await props.api.createConversation(id);
      if (created.project_id !== id || !isProjectId(created.id)) throw Error();
      conversation.value = created.id;
    }
    const reply = await props.api.sendMessage(id, conversation.value, question);
    messages.value.push({ question, answer: reply.answer });
    prompt.value = "";
  }, "未收到完整回复，请先查看对话记录，避免重复发送。");
}
function finish() {
  return run(async () => {
    await props.api.commitConversation(conversation.value);
    messages.value = [];
    conversation.value = "";
  }, "未确认会话已提交，请检查对话记录。");
}
</script>

<template>
  <section class="mx-auto max-w-2xl">
    <div class="mb-6 flex items-center justify-between">
      <span class="font-mono text-xs tracking-widest text-valid-700">● LOCAL / 本地工作区</span>
      <button class="text-xs text-zinc-500" :disabled="busy" @click="emit('disconnect')">
        断开连接
      </button>
    </div>
    <ol class="mb-5 flex gap-2">
      <li
        v-for="(label, i) in labels"
        :key="label"
        :aria-current="step === i ? 'step' : undefined"
        class="flex-1 border-t-2 pt-2 text-xs"
        :class="
          step === i
            ? 'border-record-600 font-semibold text-record-700'
            : i < step
              ? 'border-valid-600 text-valid-700'
              : 'border-zinc-200 text-zinc-500'
        "
      >
        <span class="mr-1 font-mono">0{{ i + 1 }}</span> {{ label }}
      </li>
    </ol>
    <div class="rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm sm:p-8">
      <fieldset :disabled="busy" class="min-w-0">
        <template v-if="step === 0">
          <h1>选择记忆项目</h1>
          <p>每个项目独立保存对话和记忆。选择已有项目，或给新项目起个名字。</p>
          <div v-if="projects.length" class="my-5 grid max-h-64 gap-2 overflow-auto">
            <button
              v-for="p in projects"
              :key="p.id"
              data-project
              class="flex items-center justify-between gap-3 rounded-xl border border-zinc-200 p-4 text-left hover:border-record-500 hover:bg-record-50"
              @click="select(p)"
            >
              <span class="min-w-0">
                <strong class="block truncate">{{ p.name }}</strong>
                <span class="block truncate font-mono text-xs text-zinc-500">{{ p.id }}</span>
              </span>
              <span class="shrink-0 text-sm text-record-700">选择 →</span>
            </button>
          </div>
          <form @submit.prevent="select()">
            <label>
              新项目名称
              <input
                v-model="name"
                aria-label="新项目名称"
                required
                maxlength="80"
                placeholder="例如 demo"
              />
            </label>
            <button class="primary" :disabled="!name.trim()">创建项目并继续</button>
          </form>
        </template>
        <template v-else-if="selected">
          <div class="mb-4 flex justify-between gap-4 text-sm">
            <button @click="back">← 更换项目</button>
            <button class="text-record-700" @click="emit('enter', selected.id)">
              进入记忆中心 →
            </button>
          </div>
          <h1 class="break-words">{{ selected.name }}</h1>
          <template v-if="step === 1">
            <p>模型配置由本机所有项目共享。密钥在服务端加密保存，保存时不会调用模型。</p>
            <form @submit.prevent="configure">
              <div v-if="needText">
                <label>
                  DeepSeek · 对话与记忆提取
                  <input
                    v-model.trim="textKey"
                    aria-label="DeepSeek API Key"
                    required
                    minlength="8"
                    type="password"
                    autocomplete="off"
                    placeholder="DeepSeek API Key"
                  />
                </label>
                <label>
                  文本模型
                  <input v-model="chatModel" required pattern=".*\S.*" />
                </label>
              </div>
              <p v-else class="configured">
                ✓ 对话 {{ slots?.chat?.model }} · 提取 {{ slots?.extraction?.model }}
              </p>
              <div v-if="needVector">
                <label>
                  阿里云百炼 · 北京地域
                  <input
                    v-model.trim="vectorKey"
                    aria-label="百炼 API Key"
                    type="password"
                    required
                    minlength="8"
                    autocomplete="off"
                    placeholder="DashScope API Key"
                  />
                </label>
                <label>
                  向量模型 · 1024 维
                  <input v-model="embeddingModel" required pattern=".*\S.*" />
                </label>
              </div>
              <p v-else class="configured">✓ 向量 {{ slots?.embedding?.model }}</p>
              <button class="primary">
                {{ needText || needVector ? "保存并继续" : "开始对话" }}
              </button>
            </form>
          </template>
          <template v-else>
            <p>发送后将调用模型，可能产生费用。记忆会在后台提取。离开此页前可先提交对话。</p>
            <div aria-live="polite" class="mt-4 grid gap-4">
              <div
                v-for="(m, i) in messages"
                :key="i"
                class="grid gap-3 whitespace-pre-wrap break-words text-sm leading-6"
              >
                <div class="ml-auto max-w-[90%] rounded-xl bg-record-50 px-4 py-2">
                  {{ m.question }}
                </div>
                <div class="rounded-xl bg-zinc-50 px-4 py-3">{{ m.answer }}</div>
              </div>
            </div>
            <form @submit.prevent="send">
              <textarea
                v-model="prompt"
                aria-label="消息"
                rows="3"
                placeholder="告诉我你在做什么项目…"
                required
              ></textarea>
              <button class="primary" :disabled="!prompt.trim()">
                {{ busy ? "处理中…" : "发送" }}
              </button>
              <button
                v-if="conversation"
                type="button"
                class="text-sm text-record-700"
                @click="finish"
              >
                提交并新建对话
              </button>
            </form>
          </template>
        </template>
      </fieldset>
      <div v-if="error" class="mt-4 text-sm text-red-700" role="alert">
        {{ error }} <button class="underline" :disabled="busy" @click="back">重新加载</button>
      </div>
    </div>
  </section>
</template>
<style scoped>
h1 {
  font-size: 1.5rem;
  font-weight: 600;
  letter-spacing: -0.02em;
}
p {
  margin-top: 0.5rem;
  font-size: 0.875rem;
  line-height: 1.55;
  color: var(--color-zinc-600);
}
form {
  display: grid;
  gap: 1rem;
  margin-top: 1.5rem;
}
label {
  display: block;
  font-size: 0.875rem;
  font-weight: 500;
}
label + label {
  margin-top: 0.75rem;
  color: var(--color-zinc-600);
  font-size: 0.8rem;
}
input,
textarea {
  display: block;
  width: 100%;
  margin-top: 0.375rem;
  padding: 0.65rem 0.85rem;
  border-radius: 0.6rem;
  border: 1px solid var(--color-zinc-300);
  font-size: 0.9rem;
}
.primary {
  border-radius: 0.65rem;
  background: var(--color-zinc-950);
  color: white;
  padding: 0.75rem;
  font-size: 0.9rem;
  font-weight: 500;
}
button {
  cursor: pointer;
}
button:disabled {
  opacity: 0.45;
  cursor: default;
}
.configured {
  background: var(--color-valid-50);
  color: var(--color-valid-700);
  padding: 0.85rem;
  border-radius: 0.6rem;
}
</style>
