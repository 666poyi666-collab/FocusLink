package app.focuslink.mobile;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class FocusLinkConfigTest {
    @Test
    public void buildVariantKeepsItsExpectedIdentityAndEndpoint() {
        assertEquals(System.getProperty("focuslink.expectedApplicationId", "app.focuslink.mobile"), BuildConfig.APPLICATION_ID);
        assertEquals(1405, BuildConfig.VERSION_CODE);
        assertEquals("1.13.0", BuildConfig.VERSION_NAME);
        assertEquals("", BuildConfig.DEFAULT_SYNC_ENDPOINT);
        assertEquals(
            "https://foxlink-mcp.focuslink-poyi-6465e9.workers.dev",
            BuildConfig.CANONICAL_SYNC_ORIGIN
        );
    }
}
