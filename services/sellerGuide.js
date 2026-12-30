// The checklist, quick answers and AI all use these same instructions.
export const titles = {
  create: 'Create your store',
  product: 'Add your first product',
  website: 'Customize and publish',
  checkout: 'Review checkout',
  share: 'Preview and share',
  payments: 'Connect Razorpay',
  domain: 'Use a custom domain',
  processing: 'Confirm and pack',
  shipping: 'Add courier tracking',
  delivery: 'Update delivery status',
};

export function topicsFor({ store, templates, limit, hasOrders, published, products, tier, whatsapp, payment, connection, approval }) {
  const topic = (id, question, steps, done) => ({ id, title: titles[id], question, steps, done });
  const create = topic('create', 'How do I choose a store link?', [
    'Enter the name customers will see. Choose a short slug with 3–30 letters, numbers or hyphens.',
    'Wait for the availability check. You can add a WhatsApp number and logo later in Settings.',
    'Select Create store to open your dashboard.',
  ], !!store);
  if (!store) return [create];
  const premium = tier === 'premium';
  const topics = [
    create,
    topic('product', 'How do I add products and stock?', [
      'In Products, select Add product. Enter a name, choose a category or create one with Manage, then set the base price in rupees.',
      'Add a description and photos. For variants, add a color, then fill in size, stock and price for each option.',
      'Select Save product. The listing goes live immediately. ' +
        (limit === null ? 'Your catalog is unlimited.' : 'Your plan allows ' + limit + ' products.'),
    ], products > 0),
    topic('website', 'How do I change my website design?', [
      templates === 1 ? 'Open Website to customize your Orbit template.' :
        'Open Website and choose from the ' + templates + ' templates included in your plan.',
      'Edit your logo, homepage banner, product selections and contact details. Check the preview on a phone.',
      'Save draft keeps changes private. Select Publish to show them on your store.',
    ], published),
    topic('checkout', 'How do payments and WhatsApp work?', [
      'Cash on delivery is available automatically. Arrange collection with your courier before dispatch.',
      whatsapp ? 'Check the saved WhatsApp number in Settings. Customers can send their cart to that number.' :
        'For WhatsApp, enter your business mobile number in Settings and select Save changes. Include the country code for numbers outside India.',
      (premium ? 'Online checkout has a separate Razorpay guide. ' : 'Razorpay online checkout requires Premium. ') +
        'Open your storefront and check the cart and checkout options before confirming this step.',
    ], store.guideCheckoutTier === tier),
    topic('share', 'Where is my store link?', [
      'Select Open storefront and check your product, price and contact details.',
      'Select Copy store URL at the top of your dashboard. Paste it into a message or your social profile.',
      'After you share the link, mark this step complete. A new store slug needs a new link.',
    ], store.guideSharedSlug === store.slug),
  ];
  if (premium) topics.push(
    topic('payments', 'How do I connect Razorpay?', [
      payment === 'razorpay' ? 'Live Razorpay checkout is enabled. Verify the merchant shown in Payments.' :
        payment ? 'Your current checkout is for testing. It cannot collect money.' :
        connection === 'live' ? 'Live connections are available. Check the merchant and mode before enabling payments.' :
        connection === 'test' ? 'Only test connections are available. No money is collected.' :
        'New Razorpay connections are currently unavailable. Keep using cash on delivery.',
      approval === 'reconnect' ? 'Reconnect your original merchant account from Payments.' :
        approval === 'kyc_pending' ? 'Select Complete Razorpay setup and finish KYC on Razorpay.' :
        approval === 'needs_clarification' ? 'Razorpay needs more information. Provide the requested details on their dashboard.' :
        approval === 'under_review' ? 'Razorpay is reviewing your application. Check back in Payments.' :
        approval === 'awaiting_confirmation' ? 'Awaiting confirmation. Ask support to check delivery if your Razorpay account already shows Active.' :
        ['suspended', 'rejected'].includes(approval) ? 'Checkout is blocked. Contact Razorpay about your account status.' :
        approval === 'activated' ? 'Merchant approval confirmed. Check the account and mode in Payments.' :
        'Open Payments and select Set up payments when available. You can opt in to automatic checkout after approval.',
      'Sign in or register and grant access on Razorpay. Check Business & KYC in Payments for any remaining setup. Never share your API secret or OTP.',
      'Add your first bank account during Razorpay setup. To review or change it, choose Manage bank details, then Account & Settings → Bank account details on Razorpay.',
      'Check the merchant ID and mode. Once Active, enable checkout if you did not opt in. Only live mode collects money.',
      'At standard checkout, choose Razorpay under Payment method. After a successful payment, refresh Payments and open the order in Transactions.',
    ], approval === 'activated' && (payment === 'razorpay' || payment === 'razorpay_test')),
    topic('domain', 'Can I use my own domain?', [
      'Get a domain you own. In Settings, open Connect custom domain and enter the hostname without https:// or a path.',
      'Choose automatic connection if offered and approve it at your provider, or add the displayed DNS records yourself.',
      'Check verification. Keep using your store link until the domain is connected and opens securely.',
    ]),
  );
  if (hasOrders) topics.push(
    topic('processing', 'How do I start a new order?', [
      'In Orders, open View details. Confirm the items, payment method, address and phone number.',
      'Choose processing under New status, then select Update status. Check payment separately for prepaid orders.',
      'Use Copy delivery label, pack the correct items securely and attach the label.',
    ]),
    topic('shipping', 'Where do I add a tracking number?', [
      'Arrange pickup or drop off the parcel. Keep the courier receipt.',
      'In Shipping information, enter the courier company and tracking number exactly as printed. Add an HTTPS tracking link and estimated date if available.',
      'Save shipping keeps the current status. Choose Mark shipped only after handing the parcel to the courier.',
    ]),
    topic('delivery', 'How do I mark an order delivered?', [
      'Follow the tracking number with the courier. Delivery updates are manual.',
      'When the courier confirms the final delivery run, choose out for delivery under New status and select Update status.',
      'Select Mark delivered only after delivery is confirmed. This closes the delivery workflow.',
    ]),
  );
  return topics;
}
