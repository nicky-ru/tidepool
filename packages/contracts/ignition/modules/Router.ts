import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

export default buildModule('RouterDeployment', (m) => {
  const router = m.contract('Router', [
    m.getParameter('callbackProxy'),
    m.getParameter('coordinator'),
    m.getParameter('coordinatorChainId'),
    m.getParameter('token'),
    m.getParameter('merchant'),
    m.getParameter('maker'),
    m.getParameter('operator'),
  ]);
  return { router };
});
