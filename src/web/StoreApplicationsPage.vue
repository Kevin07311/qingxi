<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { call } from './api';
import { facilityOptions } from './contractorContent';
interface Application {
  id: string; store_name: string; address: string; contact_name: string; contact_phone: string;
  business_type: string; facilities: Record<string, boolean>; status: 'pending' | 'approved' | 'rejected'; review_note: string;
}
const items = ref<Application[]>([]);
const editing = ref<Application>();
const error = ref('');
const message = ref('');
const busy = ref(false);
const statuses = { pending: '待审核', approved: '已通过', rejected: '已驳回' };
async function load() {
  try { items.value = (await call<{ items: Application[] }>('/account/applications')).items; }
  catch (cause) { error.value = cause instanceof Error ? cause.message : '申请读取失败'; }
}
function edit(item: Application) { editing.value = { ...item, facilities: { ...item.facilities } }; }
async function resubmit() {
  if (!editing.value || busy.value) return;
  busy.value = true; error.value = ''; message.value = '';
  const item = editing.value;
  try {
    await call('/account/applications/' + item.id + '/resubmit', {
      requestId: crypto.randomUUID(), storeName: item.store_name, address: item.address,
      contactName: item.contact_name, contactPhone: item.contact_phone, businessType: item.business_type,
      facilities: Object.fromEntries(Object.entries(item.facilities).filter(([, selected]) => selected)),
    });
    editing.value = undefined;
    message.value = '修改后的申请已提交审核。';
    await load();
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '申请重提失败'; }
  finally { busy.value = false; }
}
onMounted(load);
</script>
<template>
  <section class="panel">
    <h1>我的门店申请</h1>
    <p>审核通过后重新登录，即可查看本店工单和提交清洗预约。</p>
    <button class="ghost" type="button" @click="load">刷新审核进度</button>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="message" class="success" role="status">{{ message }}</p>
    <ul class="rows"><li v-for="(item, index) in items" :key="item.id">
      <div><strong>{{ item.store_name }}</strong><p>{{ statuses[item.status] }}</p><p v-if="item.review_note">审核意见 {{ item.review_note }}</p></div>
      <button v-if="index === 0 && item.status === 'rejected'" class="ghost" type="button" @click="edit(item)">修改并重新提交</button>
    </li></ul>
    <form v-if="editing" class="form-stack" @submit.prevent="resubmit">
      <h2>修改门店资料</h2>
      <label>门店名称<input v-model="editing.store_name" required minlength="2" maxlength="120"></label>
      <label>经营地址<input v-model="editing.address" required minlength="2" maxlength="240"></label>
      <label>联系人<input v-model="editing.contact_name" required maxlength="80"></label>
      <label>联系电话<input v-model="editing.contact_phone" required minlength="5" maxlength="30"></label>
      <label>餐饮类型<input v-model="editing.business_type" required maxlength="80"></label>
      <fieldset><legend>排烟设施</legend><label v-for="item in facilityOptions" :key="item.key"><input v-model="editing.facilities[item.key]" type="checkbox">{{ item.label }}</label></fieldset>
      <button class="primary" :disabled="busy">提交修改后的申请</button>
    </form>
  </section>
</template>
<style scoped>
fieldset { display: flex; flex-wrap: wrap; gap: 12px; border: 1px solid var(--line); }
fieldset label { display: flex; align-items: center; gap: 6px; }
fieldset input { width: 18px; min-height: 18px; }
</style>
