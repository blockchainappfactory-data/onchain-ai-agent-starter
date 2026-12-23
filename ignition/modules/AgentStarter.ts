import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";
import { encodeAbiParameters, parseAbiParameters, parseEther } from "viem";

/**
 * Deploys AgentCreditToken, ECDSAVerifier, and AgentWallet to the local Hardhat network,
 * funds the AgentWallet with an initial token allocation, and allowlists the token contract.
 */
export default buildModule("AgentStarterModule", (m) => {
  const owner = m.getAccount(0);

  const token = m.contract("AgentCreditToken", [
    m.getParameter("name", "Agent USD"),
    m.getParameter("symbol", "AUSD"),
    m.getParameter("cap", parseEther("1000000")),
    m.getParameter("initialSupply", parseEther("100000")),
    owner,
  ]);

  const verifier = m.contract("ECDSAVerifier");

  // Default Hardhat account #1 as the off-chain AI agent signer
  const agentKey = encodeAbiParameters(parseAbiParameters("address"), [
    "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  ]);

  const wallet = m.contract("AgentWallet", [
    owner,
    verifier,
    m.getParameter("agentKey", agentKey),
    m.getParameter("maxValuePerTx", parseEther("1")),
    m.getParameter("dailySpendLimit", parseEther("3")),
  ]);

  m.call(wallet, "setAllowedTarget", [token, true], { from: owner });
  m.call(token, "transfer", [wallet, parseEther("1000")], { from: owner });

  return { token, verifier, wallet };
});
