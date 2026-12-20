import { defineConfig } from 'vite';

declare const process: {
  env: {
    GITHUB_ACTIONS?: string;
  };
};

export default defineConfig({
  base: process.env.GITHUB_ACTIONS ? '/robot_hand_studio/' : '/',
});
