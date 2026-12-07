package com.mynikatech.memgine.component.commerce

import com.mynikatech.memgine.exception.BadRequestException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class CatalogLifecycleProviderReviewTest {
    @Test fun `reads separate short code and current variant price`() {
        val (_,products)=parseLifecyclePoyntCatalog("""{"id":"catalog","businessId":"business","name":"Bakery","categories":[{"id":"baked","products":[{"product":{"id":"bread","name":"Bread","sku":"sku-1","shortCode":"B01","price":{"amount":399},"variants":[{"id":"large","name":"Large","price":{"amount":599}}]}}]}]}""","catalog","business","CAD")
        val row=products.single()
        assertEquals("sku-1",row.externalSku)
        assertEquals("B01",row.shortCode)
        assertEquals("large",row.externalVariantId)
        assertEquals(599L,row.unitPriceMinor)
        assertEquals("baked",row.externalCategories.single().externalCategoryId)
    }
    @Test fun `rejects different business`() {
        assertFailsWith<BadRequestException> { parseLifecyclePoyntCatalog("""{"id":"catalog","businessId":"other","categories":[]}""","catalog","business","CAD") }
    }
    @Test fun `rejects conflicting duplicate products`() {
        assertFailsWith<BadRequestException> { parseLifecyclePoyntCatalog("""{"id":"catalog","businessId":"business","products":[{"product":{"id":"p","name":"Bread","price":199}},{"product":{"id":"p","name":"Bread","price":299}}],"categories":[]}""","catalog","business","CAD") }
    }
    @Test fun `does not restore inactive products`() {
        val (_,products)=parseLifecyclePoyntCatalog("""{"id":"catalog","businessId":"business","products":[{"product":{"id":"p","name":"Bread","active":false,"price":199}}],"categories":[]}""","catalog","business","CAD")
        assertEquals(0,products.size)
    }
}
