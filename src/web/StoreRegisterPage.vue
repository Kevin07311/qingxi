<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { call } from './api';
interface Company { id: string; name: string }
const companies = ref<Company[]>([]); const companyId = ref(''); const username = ref(''); const password = ref('');
const storeName = ref(''); const address = ref(''); const contactName = ref(''); const contactPhone = ref(''); const businessType = ref('');
const facilities = ref<Record<string, boolean>>({}); const busy = ref(false); const error = ref(''); const message = ref('');
const types = ['湘菜','烧烤','蒸煮烘焙','轻餐饮','其他餐饮类型'];
const facilityOptions = [{ key:'hood',label:'烟罩' },{ key:'baffle',label:'挡油板' },{ key:'waterWheel',label:'运水风轮' },{ key:'duct',label:'排烟管道' },{ key:'fan',label:'风机' },{ key:'purifier',label:'油烟净化器' },{ key:'photolysis',label:'光解设备' }];
onMounted(async () => { try { const result = await call<{ companies: Company[] }>('/public/companies'); companies.value = result.companies; } catch (cause) { error.value = cause instanceof Error ? cause.message : '履约公司列表读取失败'; } });
async function submit() {
  busy.value = true; error.value = ''; message.value = '';
  try { const result = await call<{ status: string }>('/accounts/register-store', { username: username.value, password: password.value, companyId: companyId.value, storeName: storeName.value, address: address.value, contactName: contactName.value, contactPhone: contactPhone.value, businessType: businessType.value, facilities: Object.fromEntries(Object.entries(facilities.value).filter(([, selected]) => selected)) }); message.value = '申请已提交。审核通过后可使用用户名和密码登录查看本店服务。'; password.value = ''; }
  catch (cause) { error.value = cause instanceof Error ? cause.message : '门店申请未能提交'; }
  finally { busy.value = false; }
}
</script>
<template>
  <section class="panel store-register"><p class="eyebrow">门店账号申请</p><h1>注册门店并申请接入</h1><p class="muted">选择履约公司，提交门店资料。公司审核通过后账号自动绑定门店。</p>
    <form class="form-stack" @submit.prevent="submit"><div class="form-grid"><label>履约公司<select v-model="companyId" required><option value="" disabled>选择履约公司</option><option v-for="item in companies" :key="item.id" :value="item.id">{{ item.name }}</option></select></label><label>门店名称<input v-model="storeName" required minlength="2" maxlength="120"></label><label>用户名<input v-model="username" required minlength="3" maxlength="80" autocomplete="username"></label><label>登录密码<input v-model="password" type="password" required minlength="8" maxlength="200" autocomplete="new-password"></label><label>联系人<input v-model="contactName" required maxlength="80"></label><label>联系电话<input v-model="contactPhone" required minlength="5" maxlength="30"></label><label>餐饮类型<select v-model="businessType" required><option value="" disabled>请选择</option><option v-for="type in types" :key="type">{{ type }}</option></select></label></div><label>经营地址<textarea v-model="address" required minlength="2" maxlength="240"></textarea></label><fieldset><legend>排烟设施</legend><label v-for="item in facilityOptions" :key="item.key"><input v-model="facilities[item.key]" type="checkbox">{{ item.label }}</label></fieldset><p v-if="error" class="error" role="alert">{{ error }}</p><p v-if="message" class="success" role="status">{{ message }}</p><button class="primary" :disabled="busy">提交审核申请</button></form>
  </section>
</template>
<style scoped>
.form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:1rem}.store-register fieldset{display:flex;flex-wrap:wrap;gap:1rem;border:1px solid #d7dfdc;border-radius:.5rem;padding:1rem}
.store-register fieldset label{display:flex;flex-direction:row;align-items:center;gap:.4rem;font-weight:400}
.store-register fieldset input[type="checkbox"]{width:2em;height:2em;min-height:2em;padding:0;margin:0;flex:none;accent-color:var(--teal)}
</style>
