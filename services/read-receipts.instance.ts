// Nexus Chat — Read Receipts Service 组合根
// 只在服务端（Route Handler）引用；单元测试直接注入假依赖，不加载本文件。

import { createAnonClientWithToken } from '@/db/clients/browser';
import {
    createReadReceiptsRepo,
    type ReadReceiptsClient,
} from '@/db/read-receipts.repo';
import { ReadReceiptService } from '@/services/read-receipts';

/** 生产仓储：用短期 access_token 让 PostgREST 解析 auth.uid() */
const readReceiptsRepo = createReadReceiptsRepo(
    (accessToken) => createAnonClientWithToken(
        accessToken,
    ) as unknown as ReadReceiptsClient,
);

/** 生产环境单例 */
export const readReceiptService = new ReadReceiptService({
    repository: readReceiptsRepo,
});
