import { createRouter, createWebHashHistory } from "vue-router";
import { useHelloStore } from "@/stores/hello";
import { useWorkspaceStore } from "@/stores/workspace";
import { publicWeb } from "@/stores/multiTenant";
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: "/",
      // 沙雕部署：打开地址直接进原版画布工作区，不落原版首页。
      redirect: () => publicWeb.value ? "/home" : "/workspace",
    },
    {
      path: "/hello",
      beforeEnter: async () => publicWeb.value || await useHelloStore().load() ? { path: publicWeb.value ? "/home" : "/workspace", replace: true } : true,
      component: () => import("@/pages/hello/index.vue"),
    },
    {
      path: "/home",
      component: () => import("@/pages/home/index.vue"),
    },
    {
      path: "/canvas",
      redirect: "/workspace",
    },
    {
      path: "/workspace",
      beforeEnter: () => publicWeb.value && !useWorkspaceStore().project ? { path: "/home", replace: true } : true,
      component: () => import("@/pages/workspace/host.vue"),
    },
    { path: "/multiTenant/:pathMatch(.*)*", redirect: "/home" },
  ],
});
export default router;
