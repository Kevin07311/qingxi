import { createApp } from 'vue';
import { createRouter, createWebHistory } from 'vue-router';
import App from './App.vue';
import './style.css';

const routeOutlet = { template: '<span></span>' };
const router = createRouter({
  history: createWebHistory(),
  routes: ['/', '/contractor', '/work-orders', '/work-orders/:id', '/scan', '/s/:traceCode', '/s/:traceCode/work-orders/:id', '/client/history', '/client/rectifications', '/consult', '/client/dashboard', '/client/sites', '/client/sites/:siteId/history', '/client/quotation', '/presenter', '/archive', '/organizer', '/verify', '/:pathMatch(.*)*'].map(path => ({ path, component: routeOutlet })),
});
createApp(App).use(router).mount('#app');
