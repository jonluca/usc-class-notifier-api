import type { GetServerSideProps } from "next";
import Dashboard from "@/components/Dashboard";
import { loadDashboardPageProps } from "@/server/dashboardPage";

export default Dashboard;

export const getServerSideProps: GetServerSideProps = (context) => loadDashboardPageProps(context);
