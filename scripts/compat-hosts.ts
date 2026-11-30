/** The host lines the compatibility matrix covers: the peer floor
 *  (0.2.2-rc.3, the only line the local chamber deployment runs), its rc.4
 *  republish, the current 0.2.2 stable release, and the 0.2.3 alpha line the
 *  development host tracks. All satisfy the published peer range, which still
 *  floors at ^0.2.2-rc.3. */
export const SUPPORTED_HOSTS = ["0.2.2-rc.3", "0.2.2-rc.4", "0.2.2-rc.5", "0.2.3-alpha.2"] as const;
