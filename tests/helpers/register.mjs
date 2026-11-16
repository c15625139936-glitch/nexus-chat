// 通过 `node --import ./tests/helpers/register.mjs --test` 注册 TS 路径加载器。
import { register } from 'node:module';

register('./ts-path-loader.mjs', import.meta.url);
