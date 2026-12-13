import { fields } from './intent.js';

export const placementFields = ['placement_width', 'placement_depth', 'placement_height'];
export const deliveryOffer = 'Would you like to check the delivery route too?';

export function isDeliveryField(field) {
  return ['doorway', 'doorway_height', 'lift', 'route'].includes(field);
}

export function missingPlacement(confirmed) {
  return placementFields.find(field => {
    const value = confirmed?.[field];
    return !value?.unit || !(Number(value.low) > 0);
  });
}

export function walkthroughStep(state, routeChoice) {
  const missing = missingPlacement(state?.confirmed);
  if (missing) return { nextCheck: { field: missing, label: fields[missing] } };
  if (!state?.products.length) return {};
  if (state.walkthroughChecks?.delivery && !routeChoice) return { offerRoute: true };
  const delivery = routeChoice === 'approved' && state.walkthroughChecks?.delivery;
  return { nextCheck: delivery || state.walkthroughChecks?.installation || null };
}

export function recommendation(products) {
  const passed = products.filter(product => product.status === 'PASS');
  const pending = products.filter(product => product.status === 'PENDING');
  const names = models => models.slice(0, 3).map(({ id, name }) => ({ id, name }));
  if (passed.length) {
    return {
      status: 'verified',
      models: names(passed),
      message: 'These models passed all applicable checks.',
    };
  }
  if (pending.length) {
    return {
      status: 'pending',
      models: names(pending),
      message: 'No model has passed all checks yet. These options still have checks pending.',
    };
  }
  return {
    status: 'no_match',
    models: [],
    message: products.length ? 'Every shortlisted model failed at least one check.' :
      'No catalog models match your current preferences.',
  };
}
