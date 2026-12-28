<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { call } from './api';
interface Account { id: string; username: string; display_name: string; account_role: string; status: string }
interface Order { id: string; code: string; site_name: string; responsible_person: string; assigned_name: string | null }
const accounts = ref<Account[]>([]);
const orders = ref<Order[]>([]);
const username = ref(''); const password = ref(''); const name = ref('');
const accountId = ref(''); const workOrderId = ref(''); const busy = ref(false); const message = ref(''); const error = ref('');
async function load() {
  try {
    const [a, o] = await Promise.all([call<{ accounts: Account[] }>('/accounts'), call<{ orders: Order[] }>('/accounts/assignable-orders')]);
    accounts.value = a.accounts.filter(row => row.account_role === 'staff'); orders.value = o.orders;
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '账号资料读取失败'; }
}
async function createStaff() {
  busy.value = true; error.value = ''; message.value = '';
  try { await call('/accounts/staff', { username: username.value, password: password.value, name: name.value }); username.value = ''; password.value = ''; name.value = ''; message.value = '施工账号已创建'; await load(); }
  catch (cause) { error.value = cause instanceof Error ? cause.message : '施工账号创建失败'; }
  finally { busy.value = false; }
}
async function assign() {
  busy.value = true; error.value = ''; message.value = '';
  try { await call('/accounts/assign', { accountId: accountId.value, workOrderId: workOrderId.value }); message.value = '派工已保存'; await load(); }
  catch (cause) { error.value = cause instanceof Error ? cause.message : '派工失败'; }
  finally { busy.value = false; }
}
onMounted(load);
</script>
<template>
  <section class="panel account-page">
    <p class="eyebrow">履约公司管理</p><h1>施工账号与派工</h1>
    <div class="account-grid">
      <form class="form-stack" @submit.prevent="createStaff"><h2>创建施工账号</h2><label>人员姓名<input v-model="name" required maxlength="80"></label><label>用户名<input v-model="username" required minlength="3" maxlength="80" autocomplete="username"></label><label>初始密码<input v-model="password" type="password" required minlength="8" maxlength="200" autocomplete="new-password"></label><button class="primary" :disabled="busy">创建账号</button></form>
      <form class="form-stack" @submit.prevent="assign"><h2>分配工单</h2><label>施工人员<select v-model="accountId" required><option value="" disabled>选择施工账号</option><option v-for="item in accounts" :key="item.id" :value="item.id">{{ item.display_name }} · {{ item.username }}</option></select></label><label>工单<select v-model="workOrderId" required><option value="" disabled>选择工单</option><option v-for="order in orders" :key="order.id" :value="order.id">{{ order.site_name }} · {{ order.code }} · {{ order.assigned_name ? '当前：' + order.assigned_name : '待派工' }}</option></select></label><button class="primary" :disabled="busy">保存派工</button></form>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p><p v-if="message" class="success" role="status">{{ message }}</p>
    <h2>施工人员</h2><ul class="rows"><li v-for="item in accounts" :key="item.id"><strong>{{ item.display_name }}</strong><span>{{ item.username }}</span><span class="state">{{ item.status === 'active' ? '启用' : '停用' }}</span></li></ul>
  </section>
</template>
<style scoped>
.account-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:1.5rem}.account-page h2{margin-top:1.5rem}
</style>
